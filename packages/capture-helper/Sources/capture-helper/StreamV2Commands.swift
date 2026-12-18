import Foundation

/// Handles one v2 JSON stdin line. Returns true when the session should quit.
/// Adds and reconfigures run off the stdin loop so `idr`/`remove` stay responsive.
func handleStreamCommandV2(_ line: String, controller: CaptureController, session: SessionIO) -> Bool {
    let command: V2Command
    switch parseV2Command(line) {
    case .success(let parsed):
        command = parsed
    case .failure(let error):
        reportInvalidV2Command(error, session: session)
        return false
    }

    switch command {
    case .quit:
        return true
    case .add(let add):
        Task {
            do {
                let slot = try await controller.addV2Window(add)
                var event = controller.slotEventFields(slot)
                event["type"] = "added"
                event["targetId"] = add.targetId
                session.emitJSONLine(event, toStderr: true)
            } catch {
                session.logEvent(
                    ("type", "add_failed"),
                    ("targetId", add.targetId),
                    ("generation", Int(add.generation)),
                    ("error", "\(error)")
                )
            }
        }
    case .idr(let index, let generation):
        let (check, slot) = controller.slot(at: index, generation: generation)
        guard let slot else {
            reportRejected("idr", index: Int(index), generation: Int(generation), check: check, session: session)
            return false
        }
        slot.delegate.requestKeyframe()
    case .remove(let index, let generation):
        let check = controller.removeWindowCapture(index: index, generation: generation)
        guard check == .ok else {
            reportRejected("remove", index: Int(index), generation: Int(generation), check: check, session: session)
            return false
        }
        session.logEvent(("type", "removed"), ("index", Int(index)), ("generation", Int(generation)))
    case .reconfigure(let index, let generation, let quality):
        let (check, slot) = controller.slot(at: index, generation: generation)
        guard let slot else {
            reportRejected("reconfigure", index: Int(index), generation: Int(generation), check: check, session: session)
            return false
        }
        slot.controlQueue.async {
            do {
                try controller.reconfigure(slot, quality: quality)
                var event = controller.slotEventFields(slot)
                event["type"] = "reconfigured"
                session.emitJSONLine(event, toStderr: true)
            } catch {
                session.logEvent(
                    ("type", "reconfigure_failed"),
                    ("index", Int(index)),
                    ("generation", Int(generation)),
                    ("error", "\(error)")
                )
            }
        }
    }
    return false
}

private func reportRejected(_ cmd: String, index: Int, generation: Int, check: SlotCommandCheck, session: SessionIO) {
    session.logEvent(
        ("type", "command_rejected"),
        ("cmd", cmd),
        ("index", index),
        ("generation", generation),
        ("reason", check.rejectionReason ?? "invalid")
    )
}

private func reportInvalidV2Command(_ error: V2CommandError, session: SessionIO) {
    switch error.cmd {
    case "add":
        var event: [String: Any] = ["type": "add_failed", "error": error.message]
        if let targetId = error.targetId { event["targetId"] = targetId }
        if let generation = error.generation { event["generation"] = generation }
        session.emitJSONLine(event, toStderr: true)
    case "reconfigure", "idr", "remove":
        var event: [String: Any] = ["type": "command_rejected", "cmd": error.cmd ?? "", "reason": "invalid", "error": error.message]
        if let index = error.index { event["index"] = index }
        if let generation = error.generation { event["generation"] = generation }
        session.emitJSONLine(event, toStderr: true)
    default:
        session.logErrorMessage(code: "invalid_command", message: error.message)
    }
}
