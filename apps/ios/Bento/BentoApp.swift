import SwiftUI

@main
struct BentoApp: App {
    @State private var session = Session()

    var body: some Scene {
        WindowGroup {
            if let credentials = session.credentials {
                ProjectsView(api: credentials.api, expire: { session.signOut(credentials, expired: true) },
                             signOut: { session.signOut(credentials) }, sessionError: session.error)
                    .id(credentials.server)
            } else {
                SignInView(session: session)
            }
        }
    }
}

private struct SignInView: View {
    @Bindable var session: Session
    @Environment(\.openURL) private var openURL

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("https://bento.example.com", text: $session.address)
                        .accessibilityLabel("Server address")
                        .keyboardType(.URL)
                        .textContentType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .disabled(session.attempt != nil)
                } header: { Text("Server address") } footer: {
                    Text("Use the address where you sign in to Bento in your browser.")
                }
                if let approval = session.approval {
                    Section("Approve in your browser") {
                        Text(approval.code).font(.title2.monospaced()).textSelection(.enabled)
                            .accessibilityLabel("Device code: \(approval.code)")
                        Button("Open browser", systemImage: "safari") { openURL(approval.url) }
                        Text("Compare this code with the browser, approve access, then return here.")
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                }
                if session.attempt != nil {
                    ProgressView(session.approval == nil ? "Requesting a code…" : "Waiting for approval…")
                    Button("Cancel", role: .cancel) { session.cancel() }
                } else {
                    Button("Sign in") { session.attempt = UUID() }
                        .disabled(session.address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
                if let error = session.error { Text(error).foregroundStyle(.red) }
            }
            .navigationTitle("Bento")
            .task(id: session.attempt) { if let attempt = session.attempt { await session.signIn(attempt) } }
        }
    }
}

private struct ProjectsView: View {
    let api: BentoAPI
    let expire: () -> Void
    let signOut: () -> Void
    let sessionError: String?
    @State private var projects: [Project]?
    @State private var error: String?
    @State private var reload = 0
    @State private var teams: [Team] = []
    @State private var activeTeam: String?
    @State private var teamSelection: TeamSelection?
    @State private var switching = false

    private struct TeamSelection: Identifiable {
        let id = UUID()
        let organization: String?
    }

    var body: some View {
        NavigationStack {
            Group {
                if let error {
                    ContentUnavailableView {
                        Label("Could not load projects", systemImage: "exclamationmark.circle")
                    } description: { Text(error) } actions: { Button("Retry") { reload += 1 } }
                } else if let projects {
                    if projects.isEmpty {
                        ContentUnavailableView {
                            Label("No projects", systemImage: "folder")
                        } description: {
                            Text("Create a project in Bento on the web, then refresh here.")
                        } actions: { Button("Refresh") { reload += 1 } }
                    } else {
                        List(projects) { project in
                            NavigationLink(value: project) { Label(project.name, systemImage: "folder") }
                        }
                        .refreshable { await load() }
                    }
                } else {
                    ProgressView("Loading projects…")
                }
            }
            .safeAreaInset(edge: .top) {
                if let sessionError { Text(sessionError).font(.footnote).foregroundStyle(.red).padding() }
            }
            .navigationTitle("Projects")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    if !teams.isEmpty {
                        Menu {
                            Button("Personal projects") { teamSelection = TeamSelection(organization: nil) }
                            ForEach(teams) { team in
                                Button(team.name) { teamSelection = TeamSelection(organization: team.id) }
                            }
                        } label: {
                            Label(teams.first(where: { $0.id == activeTeam })?.name ?? "Personal", systemImage: "person.2")
                        }
                        .disabled(switching)
                    }
                }
                ToolbarItem(placement: .topBarTrailing) { Button("Sign out", action: signOut) }
            }
            .navigationDestination(for: Project.self) { project in
                ChatView(project: project, server: api.server, model: ChatModel(api: api, project: project, expired: expire))
            }
            .task(id: reload) { if !switching { await load() } }
            .task(id: teamSelection?.id) {
                if let selection = teamSelection { await switchTeam(selection.organization) }
            }
        }
    }

    private func switchTeam(_ id: String?) async {
        guard id != activeTeam else { return }
        switching = true
        defer { switching = false }
        projects = nil
        error = nil
        do {
            try await api.selectTeam(id)
            await load()
        } catch {
            guard !Task.isCancelled else { return }
            if (error as? APIError)?.status == 401 { expire() }
            else { self.error = error.localizedDescription }
        }
    }

    private func load() async {
        do {
            async let result = api.projects()
            async let memberships = api.teams()
            async let current = api.activeTeam()
            let snapshot = try await (result, memberships, current)
            try Task.checkCancellation()
            projects = snapshot.0
            teams = snapshot.1
            activeTeam = snapshot.2
            error = nil
        } catch {
            guard !Task.isCancelled else { return }
            if (error as? APIError)?.status == 401 { expire() }
            else { self.error = error.localizedDescription }
        }
    }
}

private struct ChatView: View {
    let project: Project
    let server: URL
    @State var model: ChatModel
    @State private var submission: UUID?
    @State private var followsLatest = true
    @Environment(\.scenePhase) private var phase

    var body: some View {
        Group {
            if model.betaRequired {
                ContentUnavailableView {
                    Label("Beta access required", systemImage: "lock")
                } description: {
                    Text("In Bento on the web, ask a team owner or admin to allow beta features in Settings → Team. Then turn on beta features in Settings → Account.")
                } actions: {
                    Link("Open Bento", destination: server)
                    Button("Check again", action: model.retry)
                }
            } else if model.chat != nil {
                conversation
            } else if let error = model.loadError {
                ContentUnavailableView {
                    Label("Chat unavailable", systemImage: "exclamationmark.circle")
                } description: { Text(error) } actions: { Button("Retry", action: model.retry) }
            } else {
                ProgressView("Loading coordinator chat…")
            }
        }
        .navigationTitle(project.name)
        .navigationBarTitleDisplayMode(.inline)
        .task(id: phase == .active) { if phase == .active { await model.followProject() } }
        .task(id: phase == .active ? model.transcript.live?.id : nil) {
            if phase == .active, let run = model.transcript.live?.id { await model.followRun(run) }
        }
        .task(id: submission) { if submission != nil { await model.send() } }
    }

    private var conversation: some View {
        let rows = model.transcript.bubbles
        return ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    if rows.isEmpty {
                        ContentUnavailableView {
                            Label(model.chat?.featureId == nil ? "Start coordinator chat" : "No messages yet",
                                  systemImage: "bubble.left.and.bubble.right")
                        } description: {
                            Text(model.needsAgent
                                 ? "Choose an agent below and send the first message. Set up the agent’s credentials and the project’s repository and pipeline in Bento on the web."
                                 : "Write a message to your project’s coordinator.")
                        }
                    }
                    ForEach(rows) { row in bubble(row) }
                    Color.clear.frame(height: 1).id("latest")
                        .onAppear { followsLatest = true }
                        .onDisappear { followsLatest = false }
                }.padding()
            }
            .defaultScrollAnchor(.bottom)
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: rows.last?.id) { if followsLatest { proxy.scrollTo("latest", anchor: .bottom) } }
            .onChange(of: rows.last?.text) { if followsLatest { proxy.scrollTo("latest", anchor: .bottom) } }
            .overlay(alignment: .bottomTrailing) {
                if !followsLatest {
                    Button("Latest", systemImage: "arrow.down") { proxy.scrollTo("latest", anchor: .bottom) }
                        .font(.footnote).buttonStyle(.borderedProminent).padding()
                }
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) { composer }
    }

    private func bubble(_ row: Bubble) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(row.role == "user" ? "You / Team" : row.role == "assistant" ? "Coordinator" : "Bento")
                .font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            Text(row.text).textSelection(.enabled)
            if let note = row.note { Text(note).font(.caption).foregroundStyle(.secondary) }
        }
        .padding(12)
        .background(row.role == "user" ? Color.accentColor.opacity(0.12) : Color(uiColor: .secondarySystemBackground),
                    in: RoundedRectangle(cornerRadius: 14))
        .frame(maxWidth: .infinity, alignment: row.role == "user" ? .trailing : .leading)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("chat-bubble-\(row.id)")
    }

    private var composer: some View {
        @Bindable var state = model
        return VStack(alignment: .leading, spacing: 8) {
            if let error = model.loadError ?? model.connectionError ?? (model.transcript.live != nil ? model.runError : nil) {
                HStack { Text(error); Spacer(); Button("Refresh", action: model.retry) }
                    .font(.footnote).foregroundStyle(.secondary)
            }
            if let error = model.sendError { Text(error).font(.footnote).foregroundStyle(.red) }
            if model.needsAgent {
                TextField("Agent CLI (e.g. codex)", text: $state.cli)
                TextField("Model ID", text: $state.model)
            }
            if model.text.utf16.count > 20_000 {
                Text("Shorten the message to 20,000 characters or fewer.").font(.footnote).foregroundStyle(.red)
            }
            HStack(alignment: .bottom) {
                TextField("Message coordinator", text: $state.text, axis: .vertical).lineLimit(1...5)
                if model.sending { ProgressView().accessibilityLabel("Sending message") }
                else {
                    Button { submission = UUID() } label: {
                        Image(systemName: "arrow.up.circle.fill").font(.title)
                    }
                    .accessibilityLabel("Send message")
                    .disabled(!model.canSend)
                }
            }
        }
        .textFieldStyle(.roundedBorder)
        .padding()
        .background(.bar)
    }
}
