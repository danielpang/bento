import Foundation
import XCTest
@testable import Bento

final class ContractTests: XCTestCase {
    private let decoder = JSONDecoder()

    func testDeviceCodeAndSafeBrowserHandoff() throws {
        let code = try decoder.decode(DeviceCode.self, from: Data(#"{"device_code":"secret","user_code":"ABCD+1234","verification_uri":"/device","expires_in":1800,"interval":5}"#.utf8))
        let server = try BentoAPI.address("https://bento.example.com/")
        XCTAssertEqual(code.device_code, "secret")
        XCTAssertEqual(code.expires_in, 1800)
        XCTAssertEqual(code.interval, 5)
        let url = try code.approvalURL(on: server)
        XCTAssertEqual(url.path, "/device")
        XCTAssertEqual(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems, [.init(name: "user_code", value: "ABCD+1234")])
        let other = try decoder.decode(DeviceCode.self, from: Data(#"{"device_code":"secret","user_code":"ABCD","verification_uri":"/device","verification_uri_complete":"https://other.example.com/device","expires_in":1800,"interval":5}"#.utf8))
        XCTAssertThrowsError(try other.approvalURL(on: server))
        XCTAssertThrowsError(try BentoAPI.address("http://bento.example.com"))
        XCTAssertThrowsError(try BentoAPI.address("https://user:password@bento.example.com"))
    }

    func testProjectsFlagsAndUnstartedChat() throws {
        let projects = try decoder.decode([Project].self, from: Data(#"[{"id":"project-1","name":"Bento","organizationId":"team-1"}]"#.utf8))
        XCTAssertEqual(projects, [.init(id: "project-1", name: "Bento")])
        XCTAssertFalse(try decoder.decode(Flags.self, from: Data(#"{"betaTesters":false,"swarms":true}"#.utf8)).betaTesters)
        let chat = try decoder.decode(Chat.self, from: Data(#"{"featureId":null,"coordinatorAgent":null,"run":null,"threads":[]}"#.utf8))
        XCTAssertNil(chat.featureId)
        XCTAssertNil(chat.run)
    }

    func testSSEFramesWithCommentsMultilineDataAndKeepalive() {
        var parser = SSEParser()
        let frames = [": ignored", "event: run_event", "id: 8", "data: {", "data:   \"type\": \"init\"}", "",
                      "event: keepalive", "data:", "", "event: done", "data: {}", ""].compactMap { parser.feed($0) }
        XCTAssertEqual(frames, [
            SSEFrame(event: "run_event", id: "8", data: "{\n  \"type\": \"init\"}"),
            SSEFrame(event: "keepalive", id: nil, data: ""),
            SSEFrame(event: "done", id: nil, data: "{}")
        ])
    }

    func testQueuedSnapshotDoesNotRepeatANewerStreamEcho() throws {
        var transcript = Transcript()
        let pending = [
            Conversation.Pending(id: "a", text: "repeat", status: "queued", createdAt: "2026-01-01T00:00:01.000Z"),
            Conversation.Pending(id: "b", text: "repeat", status: "queued", createdAt: "2026-01-01T00:00:03.000Z")
        ]
        transcript.apply(.init(blocks: [], pending: pending), latest: .init(id: "r1", status: "running"))
        _ = try transcript.live?.receive(.init(event: "run_event", id: "3", data:
            #"{"type":"message","role":"user","text":"repeat","recordedAt":"2026-01-01T00:00:02.000Z"}"#))
        XCTAssertEqual(transcript.bubbles.map(\.id), ["r1/0", "pending/b"])
    }

    func testReplayCursorDraftAndTerminalHistoryDoNotDuplicateMessages() throws {
        var transcript = Transcript()
        let run = Chat.Run(id: "r1", status: "running")
        let empty = Conversation(blocks: [], pending: [])
        transcript.apply(empty, latest: run)
        var live = try XCTUnwrap(transcript.live)
        let first = SSEFrame(event: "run_delta", id: nil, data: #"{"channel":"text","text":"🍱","offset":0}"#)
        let second = SSEFrame(event: "run_delta", id: nil, data: #"{"channel":"text","text":" hi","offset":2}"#)
        XCTAssertTrue(try live.receive(first))
        XCTAssertTrue(try live.receive(second))
        XCTAssertEqual(live.draft, "🍱 hi")
        let message = #"{"type":"message","role":"assistant","text":"🍱 hi","recordedAt":"2026-01-01T00:00:00.000Z"}"#
        let durable = SSEFrame(event: "run_event", id: "2", data: message)
        XCTAssertTrue(try live.receive(durable))
        XCTAssertEqual(live.draft, "")
        transcript.live = live
        transcript.apply(empty, latest: run)
        live = try XCTUnwrap(transcript.live)
        XCTAssertEqual(live.cursor, 2)
        XCTAssertTrue(try live.receive(durable))
        XCTAssertEqual(live.bubbles.map(\.text), ["🍱 hi"])
        XCTAssertFalse(try live.receive(.init(event: "done", id: nil, data: "{}")))
        transcript.live = live
        let snapshot = try decoder.decode(Conversation.self, from: Data("""
            {"blocks":[{"runId":"r1","status":"succeeded","events":[\(message)],"earlier":0}],
            "pending":[{"id":"m1","text":"echoed","status":"sent","createdAt":"now"},
            {"id":"m2","text":"next","status":"queued","createdAt":"now"}]}
            """.utf8))
        transcript.apply(snapshot, latest: run) // Chat read raced the run's completion.
        XCTAssertNil(transcript.live)
        XCTAssertEqual(transcript.bubbles.map(\.text), ["🍱 hi", "next"])
        transcript.apply(snapshot, latest: .init(id: "r2", status: "queued"))
        XCTAssertEqual(transcript.live?.cursor, 0)
        XCTAssertEqual(transcript.bubbles.map(\.text), ["🍱 hi", "next"])
    }
}
