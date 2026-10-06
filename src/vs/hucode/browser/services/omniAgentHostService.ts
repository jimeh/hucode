/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { CancellationToken } from '../../../base/common/cancellation.js';
import { Event } from '../../../base/common/event.js';
import { IReference, ImmortalReference } from '../../../base/common/lifecycle.js';
import { constObservable, IObservable } from '../../../base/common/observable.js';
import { URI } from '../../../base/common/uri.js';
import { AgentHostSessionMoveUnsupportedError } from '../../../platform/agentHost/common/agentHostExtensionProtocol.js';
import { identityAgentHostResourceUriMapper } from '../../../platform/agentHost/common/agentHostUri.js';
import type {
	AuthenticateParams,
	AuthenticateResult,
	AgentHostDebugLogsArtifactKind,
	IAgentCreateSessionConfig,
	IAgentHostDebugLogsArtifact,
	IAgentHostDebugLogsChunk,
	IAgentHostManagedSettingsDiagnostics,
	IAgentHostNetworkDiagnosticsInfo,
	IAgentHostNetworkFetchResult,
	IAgentHostInspectInfo,
	IAgentHostService,
	IAgentHostSocketInfo,
	IAgentResolveSessionConfigParams,
	IAgentSessionConfigCompletionsParams,
	IAgentSessionMetadata,
	IMcpNotification
} from '../../../platform/agentHost/common/agentService.js';
import type { IAgentCreateChatWorkspace } from '../../../platform/agentHost/common/agent.js';
import type { AgentChatMoveDestination } from '../../../platform/agentHost/common/agentHostChatMove.js';
import type { IRemoteWatchHandle } from '../../../platform/agentHost/common/agentHostFileSystemProvider.js';
import type { IActiveSubscriptionInfo, IAgentSubscription } from '../../../platform/agentHost/common/state/agentSubscription.js';
import type {
	CreateResourceWatchParams,
	CreateResourceWatchResult,
	ResourceCopyParams,
	ResourceCopyResult,
	ResourceDeleteParams,
	ResourceDeleteResult,
	ResourceListResult,
	ResourceMkdirParams,
	ResourceMkdirResult,
	ResourceMoveParams,
	ResourceMoveResult,
	ResourceReadResult,
	ResourceResolveParams,
	ResourceResolveResult,
	ResourceWriteParams,
	ResourceWriteResult
} from '../../../platform/agentHost/common/state/sessionProtocol.js';
import {
	ActionType,
	type ActionEnvelope,
	type ChatAction,
	type ClientAnnotationsAction,
	type ClientAutomationAction,
	type ClientAutomationRunAction,
	type ClientChangesetAction,
	type INotification,
	type IRootConfigChangedAction,
	type SessionAction,
	type TerminalAction
} from '../../../platform/agentHost/common/state/sessionActions.js';
import type {
	CompletionsParams,
	CompletionsResult,
	CreateTerminalParams,
	ResolveSessionConfigResult,
	SessionConfigCompletionsResult
} from '../../../platform/agentHost/common/state/protocol/commands.js';
import type { InitializeResult } from '../../../platform/agentHost/common/state/protocol/common/commands.js';
import type { InvokeChangesetOperationParams, InvokeChangesetOperationResult } from '../../../platform/agentHost/common/state/protocol/channels-changeset/commands.js';
import type {
	FetchAutomationRunsParams,
	FetchAutomationRunsResult,
	ListAutomationTriggerDefinitionsParams,
	ListAutomationTriggerDefinitionsResult,
	RunAutomationParams,
	RunAutomationResult
} from '../../../platform/agentHost/common/state/protocol/channels-automation/commands.js';
import {
	ComponentToState,
	createRootState,
	ROOT_STATE_URI,
	RootState,
	StateComponents
} from '../../../platform/agentHost/common/state/sessionState.js';

const unsupported = () => {
	throw new Error('Agent host is not available in the Hucode Omni shell.');
};

class StaticAgentSubscription<T> implements IAgentSubscription<T> {

	readonly onDidChange: Event<T> = Event.None;
	readonly onWillApplyAction: Event<ActionEnvelope> = Event.None;
	readonly onDidApplyAction: Event<ActionEnvelope> = Event.None;

	constructor(readonly value: T, readonly verifiedValue: T) { }
}

/**
 * Agent host stub used by the Hucode Omni shell.
 *
 * The Omni window does not create chat or agent sessions, but common workbench
 * chat contributions can still read `IAgentHostService`. This service keeps
 * those reads inert without starting VS Code's desktop agent host process.
 */
export class OmniAgentHostService implements IAgentHostService {
	declare readonly _serviceBrand: undefined;

	readonly clientId = 'hucode-omni';
	readonly resourceUris = identityAgentHostResourceUriMapper;
	readonly onAgentHostExit = Event.None;
	readonly onAgentHostStart = Event.None;
	readonly onDidNotification: Event<INotification> = Event.None;
	readonly onDidAction: Event<ActionEnvelope> = Event.None;
	readonly onMcpNotification: Event<IMcpNotification> = Event.None;
	readonly initializeResult: IObservable<InitializeResult | undefined> = constObservable(undefined);

	// Match NullAgentHostService: Omni never starts an agent-host auth flow, so
	// consumers should always observe a settled false state.
	readonly authenticationPending: IObservable<boolean> = constObservable(false);
	readonly rootState = new StaticAgentSubscription<RootState>(
		createRootState(),
		createRootState()
	);

	setAuthenticationPending(_pending: boolean): void { }
	startAgentHost(): void { }

	getSubscription<T extends StateComponents>(
		_kind: T,
		_resource: URI
	): IReference<IAgentSubscription<ComponentToState[T]>> {
		return new ImmortalReference(unsupported());
	}

	getSubscriptionUnmanaged<T extends StateComponents>(
		_kind: T,
		_resource: URI
	): IAgentSubscription<ComponentToState[T]> | undefined {
		return undefined;
	}

	getInflightSessionCreate(
		_resource: URI
	): Promise<unknown> | undefined {
		return undefined;
	}

	getActiveSubscriptions(): readonly IActiveSubscriptionInfo[] { return []; }

	dispatch(
		channel: string,
		action: SessionAction | ChatAction | TerminalAction |
			ClientChangesetAction | ClientAnnotationsAction |
			ClientAutomationAction | ClientAutomationRunAction |
			IRootConfigChangedAction
	): void {
		// Without an agent host there is no root configuration to change, so a
		// refresh request such as Codex continuation's has nothing to do.
		if (channel === ROOT_STATE_URI && action.type === ActionType.RootConfigChanged) {
			return;
		}
		unsupported();
	}

	async dispatchConfirmed<T>(
		_channel: string,
		_subscription: IAgentSubscription<T>,
		_action: SessionAction | ChatAction | TerminalAction |
			ClientChangesetAction | ClientAnnotationsAction |
			ClientAutomationAction | ClientAutomationRunAction |
			IRootConfigChangedAction,
		_token: CancellationToken
	): Promise<ActionEnvelope> { return unsupported(); }

	async restartAgentHost(): Promise<void> { unsupported(); }
	async authenticate(
		_params: AuthenticateParams
	): Promise<AuthenticateResult> { return unsupported(); }
	async listSessions(): Promise<IAgentSessionMetadata[]> { return []; }
	async createSession(
		_config?: IAgentCreateSessionConfig
	): Promise<URI> { return unsupported(); }
	async resolveSessionConfig(
		_params: IAgentResolveSessionConfigParams
	): Promise<ResolveSessionConfigResult> { return unsupported(); }
	async sessionConfigCompletions(
		_params: IAgentSessionConfigCompletionsParams
	): Promise<SessionConfigCompletionsResult> { return unsupported(); }
	async completions(
		_chat: URI,
		_params: Omit<CompletionsParams, 'channel'>
	): Promise<CompletionsResult> { return { items: [] }; }
	async listAutomationTriggerDefinitions(
		_params: ListAutomationTriggerDefinitionsParams
	): Promise<ListAutomationTriggerDefinitionsResult> { return unsupported(); }
	async runAutomation(
		_params: RunAutomationParams
	): Promise<RunAutomationResult> { return unsupported(); }
	async fetchAutomationRuns(
		_params: FetchAutomationRunsParams
	): Promise<FetchAutomationRunsResult> { return unsupported(); }
	async getCompletionTriggerCharacters(): Promise<readonly string[]> { return []; }
	async getNetworkDiagnosticsInfo(
	): Promise<IAgentHostNetworkDiagnosticsInfo> { return unsupported(); }
	async getManagedSettingsDiagnostics(
	): Promise<readonly IAgentHostManagedSettingsDiagnostics[]> { return []; }
	async diagnosticsFetch(
		_url: string
	): Promise<IAgentHostNetworkFetchResult> { return unsupported(); }
	async getSessionStateFile(_session: URI): Promise<URI | undefined> { return undefined; }
	async collectDebugLogs(
		_session: URI | undefined,
		_kind: AgentHostDebugLogsArtifactKind
	): Promise<IAgentHostDebugLogsArtifact> { return unsupported(); }
	async readDebugLogsChunk(
		_resource: URI,
		_position: number
	): Promise<IAgentHostDebugLogsChunk> { return unsupported(); }
	async startWebSocketServer(
	): Promise<IAgentHostSocketInfo> { return unsupported(); }
	async getInspectInfo(
		_tryEnable: boolean
	): Promise<IAgentHostInspectInfo | undefined> { return undefined; }
	async disposeSession(_session: URI): Promise<void> { }
	async moveSession(
		_session: URI,
		_destination: URI,
		_after: URI | undefined
	): Promise<URI> { throw new AgentHostSessionMoveUnsupportedError(); }
	async moveChat(
		_chat: URI,
		_destination: AgentChatMoveDestination
	): Promise<URI> { return unsupported(); }
	async createChat(_session: URI, _chat: URI): Promise<void> { unsupported(); }
	async setChatWorkspace(
		_chat: URI,
		_workspace: IAgentCreateChatWorkspace
	): Promise<void> { unsupported(); }
	async disposeChat(_chat: URI): Promise<void> { }
	async createTerminal(_params: CreateTerminalParams): Promise<void> { unsupported(); }
	async disposeTerminal(_terminal: URI): Promise<void> { }
	async invokeChangesetOperation(
		_params: InvokeChangesetOperationParams
	): Promise<InvokeChangesetOperationResult> { return unsupported(); }
	async handleMcpRequest(
		_channel: string,
		_method: string,
		_params: Record<string, unknown> | undefined
	): Promise<unknown> { return unsupported(); }
	async resourceList(_uri: URI): Promise<ResourceListResult> { return unsupported(); }
	async resourceRead(_uri: URI): Promise<ResourceReadResult> { return unsupported(); }
	async resourceWrite(
		_params: ResourceWriteParams
	): Promise<ResourceWriteResult> { return unsupported(); }
	async resourceCopy(
		_params: ResourceCopyParams
	): Promise<ResourceCopyResult> { return unsupported(); }
	async resourceDelete(
		_params: ResourceDeleteParams
	): Promise<ResourceDeleteResult> { return unsupported(); }
	async resourceMove(
		_params: ResourceMoveParams
	): Promise<ResourceMoveResult> { return unsupported(); }
	async resourceResolve(
		_params: ResourceResolveParams
	): Promise<ResourceResolveResult> { return unsupported(); }
	async resourceMkdir(
		_params: ResourceMkdirParams
	): Promise<ResourceMkdirResult> { return unsupported(); }
	async createResourceWatch(
		_params: CreateResourceWatchParams
	): Promise<CreateResourceWatchResult> { return unsupported(); }
	async watchResource(
		_params: CreateResourceWatchParams
	): Promise<IRemoteWatchHandle> { return unsupported(); }
}
