import CryptoKit
import EventKit
import Foundation

private struct CalendarPatch: Decodable {
    let title: String?
    let start: String?
    let end: String?
    let location: String?
}

private struct CalendarReference: Decodable {
    let id: String
    let start: Double
    let revision: String
}

private struct CalendarInput: Decodable {
    let period: String?
    let query: String?
    let from: String?
    let through: String?
    let patch: CalendarPatch?
    let reference: CalendarReference?
    var destination: String?
}

private enum CalendarFailure: String, Error {
    case invalidRange = "invalid_range"
    case invalidEvent = "invalid_event"
    case googleNotSynced = "google_not_synced"
    case ambiguousDestination = "ambiguous_destination"
    case noWritableCalendar = "no_writable_calendar"
    case eventChanged = "event_changed"
    case readOnly = "read_only"
    case storeError = "store_error"
}

private let calendarLimit = 20

// EventKit reports both Google and iCloud as CalDAV and does not expose the account host.
// Accept the provider label or a consumer Google address. An arbitrary Workspace domain alone does not identify Google.
private func isGoogleSource(type: EKSourceType, title: String) -> Bool {
    let label = title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard type == .calDAV else { return false }
    if ["google", "gmail"].contains(label) { return true }
    return label.range(of: #"^[^@\s]+@(gmail|googlemail)\.com$"#, options: .regularExpression) != nil
}

private func isGoogleCalendar(_ calendar: EKCalendar) -> Bool {
    guard let source = calendar.source else { return false }
    return calendar.type == .calDAV && !calendar.isSubscribed
        && isGoogleSource(type: source.sourceType, title: source.title)
}

private func googleDestination<T>(_ calendars: [T], named name: String?,
                                  title: (T) -> String, writable: (T) -> Bool) throws -> T {
    let matches = calendars.filter {
        writable($0) && (name == nil || title($0).caseInsensitiveCompare(name ?? "") == .orderedSame)
    }
    if matches.count > 1 { throw CalendarFailure.ambiguousDestination }
    guard let destination = matches.first else { throw CalendarFailure.noWritableCalendar }
    return destination
}

private func calendarAccess() -> String {
    switch EKEventStore.authorizationStatus(for: .event) {
    case .notDetermined: return "not_requested"
    case .restricted: return "restricted"
    case .denied: return "denied"
    case .authorized: return "granted" // authorized and fullAccess share a raw value.
    default: return "write_only"
    }
}

private func requestCalendarAccess(_ store: EKEventStore) -> String {
    var finished = false
    let completed: (Bool, Error?) -> Void = { _, _ in
        DispatchQueue.main.async { finished = true }
    }
    if #available(macOS 14, *) {
        store.requestFullAccessToEvents(completion: completed)
    } else {
        store.requestAccess(to: .event, completion: completed)
    }
    let deadline = Date().addingTimeInterval(22)
    while !finished && Date() < deadline {
        _ = RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.1))
    }
    let state = calendarAccess()
    return !finished && state != "granted" ? "prompt_pending" : state
}

private func calendarDay(_ value: String, using calendar: Calendar) -> Date? {
    let parser = DateFormatter()
    parser.calendar = calendar
    parser.timeZone = calendar.timeZone
    parser.locale = Locale(identifier: "en_US_POSIX")
    parser.dateFormat = "yyyy-MM-dd"
    guard let date = parser.date(from: value), parser.string(from: date) == value else { return nil }
    return date
}

private func calendarRange(_ input: CalendarInput, now: Date, calendar: Calendar) throws -> DateInterval {
    let today = calendar.startOfDay(for: now)
    if let period = input.period {
        if period == "week", let week = calendar.dateInterval(of: .weekOfYear, for: now) { return week }
        if period == "today", let tomorrow = calendar.date(byAdding: .day, value: 1, to: today) {
            return DateInterval(start: today, end: tomorrow)
        }
        throw CalendarFailure.invalidRange
    }
    guard let from = input.from, let through = input.through,
          let start = calendarDay(from, using: calendar),
          let last = calendarDay(through, using: calendar),
          let days = calendar.dateComponents([.day], from: start, to: last).day,
          (0..<31).contains(days),
          let end = calendar.date(byAdding: .day, value: 1, to: last)
    else { throw CalendarFailure.invalidRange }
    return DateInterval(start: start, end: end)
}

private func calendarTimestamp(_ value: String) -> Date? {
    let parser = ISO8601DateFormatter()
    if let date = parser.date(from: value) { return date }
    parser.formatOptions.insert(.withFractionalSeconds)
    return parser.date(from: value)
}

private func calendarRevision(_ event: EKEvent) -> String {
    let fields: [String] = [
        event.title ?? "", event.location ?? "", String(event.startDate.timeIntervalSince1970),
        String(event.endDate.timeIntervalSince1970), String(event.isAllDay),
        String(event.lastModifiedDate?.timeIntervalSince1970 ?? 0), event.calendar.calendarIdentifier,
    ]
    let bytes = fields.map { "\($0.utf8.count):\($0)" }.joined()
    return SHA256.hash(data: Data(bytes.utf8)).map { String(format: "%02x", $0) }.joined()
}

private func calendarRecord(_ event: EKEvent, formatter: ISO8601DateFormatter) -> [String: Any] {
    var record: [String: Any] = [
        "title": String((event.title ?? "").prefix(160)), "start": formatter.string(from: event.startDate),
        "end": formatter.string(from: event.endDate), "allDay": event.isAllDay,
        "approvalCalendar": String(event.calendar.title.prefix(80)),
        "reference": ["id": event.eventIdentifier ?? "", "start": event.startDate.timeIntervalSince1970,
                      "revision": calendarRevision(event)],
    ]
    if let location = event.location, !location.isEmpty { record["location"] = String(location.prefix(160)) }
    return record
}

private func calendarOccurrence(_ ref: CalendarReference?, store: EKEventStore, calendars: [EKCalendar]) throws -> EKEvent {
    guard let ref, !ref.id.isEmpty, ref.start.isFinite else { throw CalendarFailure.eventChanged }
    let start = Date(timeIntervalSince1970: ref.start)
    // An EventKit identifier may name a recurring series, so resolve the occurrence by its start as well.
    let window = store.predicateForEvents(withStart: start.addingTimeInterval(-1), end: start.addingTimeInterval(1), calendars: calendars)
    let matches = store.events(matching: window).filter { event in
        isGoogleCalendar(event.calendar) && event.eventIdentifier == ref.id && event.startDate == start && calendarRevision(event) == ref.revision
    }
    guard matches.count == 1, let event = matches.first else { throw CalendarFailure.eventChanged }
    return event
}

private func applyCalendarPatch(_ patch: CalendarPatch?, event: EKEvent, creating: Bool) throws {
    guard let patch, patch.title != nil || patch.location != nil || patch.start != nil || patch.end != nil else {
        throw CalendarFailure.invalidEvent
    }
    if creating && (patch.title == nil || patch.start == nil || patch.end == nil) {
        throw CalendarFailure.invalidEvent
    }
    if let title = patch.title {
        guard !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, title.count <= 160 else {
            throw CalendarFailure.invalidEvent
        }
        event.title = title
    }
    if let location = patch.location {
        guard location.count <= 160 else { throw CalendarFailure.invalidEvent }
        event.location = location.isEmpty ? nil : location
    }
    if let value = patch.start {
        guard let start = calendarTimestamp(value) else { throw CalendarFailure.invalidEvent }
        if !creating && patch.end == nil {
            if event.isAllDay {
                let calendar = Calendar.current
                guard let days = calendar.dateComponents([.day], from: event.startDate, to: event.endDate).day,
                      let end = calendar.date(byAdding: .day, value: days, to: start)
                else { throw CalendarFailure.invalidEvent }
                event.endDate = end
            } else {
                event.endDate = start.addingTimeInterval(event.endDate.timeIntervalSince(event.startDate))
            }
        }
        event.startDate = start
    }
    if let value = patch.end {
        guard let end = calendarTimestamp(value) else { throw CalendarFailure.invalidEvent }
        event.endDate = end
    }
    guard let title = event.title, !title.isEmpty, let start = event.startDate, let end = event.endDate, start < end else {
        throw CalendarFailure.invalidEvent
    }
    if event.isAllDay && (patch.start != nil || patch.end != nil) {
        let calendar = Calendar.current
        guard start == calendar.startOfDay(for: start), end == calendar.startOfDay(for: end) else {
            throw CalendarFailure.invalidEvent
        }
    }
}

func calendarCommand(_ args: [String]) -> [String: Any] {
    let operation = args.first ?? ""
    let access = calendarAccess()
    if operation == "status" { return ["ok": true, "access": access] }
    if operation == "request" {
        let result = ["not_requested", "write_only"].contains(access) ? requestCalendarAccess(EKEventStore()) : access
        return ["ok": true, "access": result]
    }
    guard ["list", "search", "create", "update", "delete", "probe"].contains(operation),
          args.count == 2, let data = args[1].data(using: .utf8),
          let input = try? JSONDecoder().decode(CalendarInput.self, from: data)
    else { return ["ok": true, "errorCode": CalendarFailure.invalidEvent.rawValue] }
    guard access == "granted" else { return ["ok": true, "access": access] }
    let store = EKEventStore()
    var calendar = Calendar(identifier: .iso8601)
    calendar.timeZone = .current
    let formatter = ISO8601DateFormatter()
    formatter.timeZone = calendar.timeZone
    do {
        let sources = store.sources
        let googleSources = sources.filter { isGoogleSource(type: $0.sourceType, title: $0.title) }
        let calendars = googleSources.flatMap { $0.calendars(for: .event) }.filter(isGoogleCalendar)
        if operation == "probe" {
            let labels = googleSources.map { source in
                let title = source.title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                return ["google", "gmail"].contains(title) ? title : "google_email"
            }
            let count: Int
            if calendars.isEmpty {
                count = 0
            } else {
                let now = Date()
                let today = calendar.startOfDay(for: now)
                guard let tomorrow = calendar.date(byAdding: .day, value: 1, to: today) else { throw CalendarFailure.invalidRange }
                let predicate = store.predicateForEvents(withStart: today, end: tomorrow, calendars: calendars)
                count = store.events(matching: predicate).filter { isGoogleCalendar($0.calendar) }.count
            }
            return ["ok": true, "access": access, "googleSourceLabels": labels.sorted(),
                    "calDAVSources": sources.filter { $0.sourceType == .calDAV }.count,
                    "googleCalendars": calendars.count, "todayEvents": count]
        }
        guard !calendars.isEmpty else { throw CalendarFailure.googleNotSynced }
        switch operation {
        case "list", "search":
            let interval = try calendarRange(input, now: Date(), calendar: calendar)
            let query = input.query?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if operation == "search", query.isEmpty || query.count > 80 || input.period != nil { throw CalendarFailure.invalidRange }
            if operation == "list", input.period == nil { throw CalendarFailure.invalidRange }
            let predicate = store.predicateForEvents(withStart: interval.start, end: interval.end, calendars: calendars)
            let events = store.events(matching: predicate).filter { event in
                isGoogleCalendar(event.calendar) && event.startDate < interval.end && event.endDate > interval.start
                    && (query.isEmpty || [event.title, event.location].compactMap { $0 }.contains { $0.localizedStandardContains(query) })
            }.sorted { $0.startDate < $1.startDate }
            return ["ok": true, "access": access, "events": events.prefix(calendarLimit).map { calendarRecord($0, formatter: formatter) },
                    "more": events.count > calendarLimit]
        case "create":
            let destination = try googleDestination(calendars, named: input.destination,
                                                       title: { $0.title }, writable: { $0.allowsContentModifications })
            let event = EKEvent(eventStore: store)
            event.calendar = destination
            try applyCalendarPatch(input.patch, event: event, creating: true)
            try store.save(event, span: .thisEvent, commit: true)
            return ["ok": true, "access": access, "event": calendarRecord(event, formatter: formatter)]
        case "update", "delete":
            let event = try calendarOccurrence(input.reference, store: store, calendars: calendars)
            guard event.calendar.allowsContentModifications else { throw CalendarFailure.readOnly }
            if operation == "delete" {
                try store.remove(event, span: .thisEvent, commit: true)
                return ["ok": true, "access": access]
            }
            try applyCalendarPatch(input.patch, event: event, creating: false)
            try store.save(event, span: .thisEvent, commit: true)
            return ["ok": true, "access": access, "event": calendarRecord(event, formatter: formatter)]
        default:
            throw CalendarFailure.invalidEvent
        }
    } catch {
        return ["ok": true, "access": access, "errorCode": (error as? CalendarFailure ?? .storeError).rawValue]
    }
}

func calendarSelfTest() -> Bool {
    var calendar = Calendar(identifier: .iso8601)
    calendar.timeZone = TimeZone(identifier: "America/Los_Angeles")!
    let now = calendarTimestamp("2026-03-08T12:00:00-07:00")!
    let today = CalendarInput(period: "today", query: nil, from: nil, through: nil, patch: nil, reference: nil)
    let week = CalendarInput(period: "week", query: nil, from: nil, through: nil, patch: nil, reference: nil)
    func range(_ from: String, _ through: String) -> DateInterval? {
        try? calendarRange(CalendarInput(period: nil, query: "Fixture", from: from, through: through,
                                         patch: nil, reference: nil), now: now, calendar: calendar)
    }
    let writable = (title: "Work", canWrite: true)
    let other = (title: "Home", canWrite: true)
    let readOnly = (title: "Read only", canWrite: false)
    func destination(_ list: [(title: String, canWrite: Bool)], _ name: String? = nil) -> String? {
        try? googleDestination(list, named: name, title: { $0.title }, writable: { $0.canWrite }).title
    }
    let checks = [
        ("Google and Gmail account labels require CalDAV", isGoogleSource(type: .calDAV, title: " Google ") && isGoogleSource(type: .calDAV, title: "GMAIL")),
        ("iCloud and generic CalDAV are excluded", !isGoogleSource(type: .calDAV, title: "iCloud") && !isGoogleSource(type: .calDAV, title: "CalDAV")),
        ("consumer Google account addresses are accepted", isGoogleSource(type: .calDAV, title: "test@gmail.com") && isGoogleSource(type: .calDAV, title: "test@googlemail.com")),
        ("arbitrary domains and lookalikes are excluded", !isGoogleSource(type: .calDAV, title: "test@company.example") && !isGoogleSource(type: .calDAV, title: "test@gmail.com.example") && !isGoogleSource(type: .calDAV, title: "Company Google")),
        ("local and Exchange sources cannot match the label", !isGoogleSource(type: .local, title: "Google") && !isGoogleSource(type: .exchange, title: "Gmail")),
        ("creation picks the sole writable Google calendar", destination([writable, readOnly]) == "Work"),
        ("multiple write destinations require a unique name", destination([writable, other]) == nil && destination([writable, other], "home") == "Home"),
        ("a duplicate title or a read-only destination is rejected", destination([other, other], "Home") == nil && destination([readOnly], "Read only") == nil),
        ("today follows local midnight across DST", (try? calendarRange(today, now: now, calendar: calendar))?.duration == 23 * 3600),
        ("the week begins on Monday", (try? calendarRange(week, now: now, calendar: calendar))?.start == calendarDay("2026-03-02", using: calendar)),
        ("search includes the entire last date", range("2026-03-01", "2026-03-31")?.end == calendarDay("2026-04-01", using: calendar)),
        ("oversized ranges are rejected", range("2026-03-01", "2026-04-01") == nil),
        ("reversed ranges are rejected", range("2026-03-31", "2026-03-01") == nil),
        ("invalid dates are rejected", range("2026-02-30", "2026-03-01") == nil),
    ]
    for (name, passed) in checks { print("\(passed ? "ok" : "FAIL") \(name)") }
    return checks.allSatisfy { $0.1 }
}
