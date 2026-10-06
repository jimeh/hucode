/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/


// #######################################################################
// ###                                                                 ###
// ### !!! PLEASE ADD COMMON IMPORTS INTO WORKBENCH.COMMON.MAIN.TS !!! ###
// ###                                                                 ###
// #######################################################################

//#region --- workbench common

import './omni.common.main.js';

// Use the local Omni pane composite implementation for the Hucode shell layout.
import './browser/paneCompositePartService.js';
import './browser/omniCommandService.js';

//#endregion


//#region --- workbench (omni desktop main)

import './electron-browser/omni.main.js';
import '../workbench/electron-browser/desktop.contribution.js';

//#endregion


//#region --- workbench parts

import '../workbench/electron-browser/parts/dialogs/dialog.contribution.js';

//#endregion


//#region --- workbench services

import '../workbench/services/textfile/electron-browser/nativeTextFileService.js';
import '../workbench/services/dialogs/electron-browser/fileDialogService.js';
import '../workbench/services/workspaces/electron-browser/workspacesService.js';
import '../workbench/services/menubar/electron-browser/menubarService.js';
import '../workbench/services/update/electron-browser/updateService.js';
import '../workbench/services/url/electron-browser/urlService.js';
import '../workbench/services/lifecycle/electron-browser/lifecycleService.js';
import '../workbench/services/host/electron-browser/nativeHostService.js';
import '../platform/meteredConnection/electron-browser/meteredConnectionService.js';
import '../workbench/services/request/electron-browser/requestService.js';
import '../workbench/services/github/electron-browser/githubService.js';
import '../platform/customizationMarketplace/electron-browser/customizationMarketplaceService.js';
import '../workbench/services/clipboard/electron-browser/clipboardService.js';
import '../workbench/services/contextmenu/electron-browser/contextmenuService.js';
import '../workbench/services/configurationResolver/electron-browser/configurationResolverService.js';
import '../workbench/services/accessibility/electron-browser/accessibilityService.js';
import '../workbench/services/keybinding/electron-browser/nativeKeyboardLayout.js';
import '../workbench/services/path/electron-browser/pathService.js';
import '../workbench/services/themes/electron-browser/nativeHostColorSchemeService.js';
import '../workbench/services/extensionManagement/electron-browser/extensionManagementService.js';
import '../workbench/services/mcp/electron-browser/mcpGalleryManifestService.js';
import '../workbench/services/mcp/electron-browser/mcpWorkbenchManagementService.js';
import '../workbench/services/encryption/electron-browser/encryptionService.js';
import '../workbench/services/imageResize/electron-browser/imageResizeService.js';
import '../workbench/services/localTranscription/electron-browser/localTranscriptionService.js';
import '../workbench/services/secrets/electron-browser/secretStorageService.js';
import '../workbench/services/localization/electron-browser/languagePackService.js';
import '../workbench/services/telemetry/electron-browser/telemetryService.js';
import '../workbench/services/extensions/electron-browser/extensionHostStarter.js';
import '../workbench/services/extensions/electron-browser/extensionLockService.js';
import '../platform/extensionResourceLoader/common/extensionResourceLoaderService.js';
import '../workbench/services/localization/electron-browser/localeService.js';
import '../workbench/services/extensions/electron-browser/extensionsScannerService.js';
import '../workbench/services/extensionManagement/electron-browser/extensionManagementServerService.js';
import '../workbench/services/extensionManagement/electron-browser/extensionGalleryManifestService.js';
import '../workbench/services/extensionManagement/electron-browser/extensionGalleryAccountService.js';
import '../workbench/services/extensionManagement/electron-browser/extensionTipsService.js';
import '../workbench/services/userDataSync/electron-browser/userDataSyncService.js';
import '../workbench/services/userDataSync/electron-browser/userDataAutoSyncService.js';
import '../workbench/services/timer/electron-browser/timerService.js';
import '../workbench/services/environment/electron-browser/shellEnvironmentService.js';
import '../workbench/services/integrity/electron-browser/integrityService.js';
import '../workbench/services/workingCopy/electron-browser/workingCopyBackupService.js';
import '../workbench/services/checksum/electron-browser/checksumService.js';
import '../platform/remote/electron-browser/sharedProcessTunnelService.js';
import '../workbench/services/tunnel/electron-browser/tunnelService.js';
import '../platform/diagnostics/electron-browser/diagnosticsService.js';
import '../platform/profiling/electron-browser/profilingService.js';
import '../platform/telemetry/electron-browser/customEndpointTelemetryService.js';
import '../platform/remoteTunnel/electron-browser/remoteTunnelService.js';
import '../workbench/services/files/electron-browser/elevatedFileService.js';
import '../workbench/services/search/electron-browser/searchService.js';
import '../workbench/services/workingCopy/electron-browser/workingCopyHistoryService.js';
import '../workbench/services/userDataSync/browser/userDataSyncEnablementService.js';
import '../workbench/services/extensions/electron-browser/nativeExtensionService.js';
import '../platform/userDataProfile/electron-browser/userDataProfileStorageService.js';
import '../workbench/services/auxiliaryWindow/electron-browser/auxiliaryWindowService.js';
import '../platform/extensionManagement/electron-browser/extensionsProfileScannerService.js';
import '../platform/sandbox/electron-browser/sandboxHelperService.js';
import '../platform/webContentExtractor/electron-browser/webContentExtractorService.js';
import '../platform/agentHost/electron-browser/agentHostMcpOAuthMetadataService.js';
import '../platform/agentHost/browser/agentHostEnablementService.js';
import '../workbench/services/browserView/electron-browser/playwrightWorkbenchService.js';
import '../workbench/services/process/electron-browser/processService.js';
import '../workbench/services/power/electron-browser/powerService.js';
import './electron-browser/omniWindowService.js';
import './browser/omniWindowUI.js';
import './browser/omniProjectsSidebarActions.js';
import './electron-browser/migration/editorMigrationCommand.contribution.js';
import './electron-browser/onboarding/onboarding.contribution.js';
import './electron-browser/onboarding/onboardingStartup.js';

import { IAgentHostService } from
	'../platform/agentHost/common/agentService.js';
import { OmniAgentHostService } from
	'./browser/services/omniAgentHostService.js';
import { IMissionControlSharingService } from
	'../platform/agentHost/common/missionControlEnvironment.js';
import { OmniMissionControlSharingService } from
	'./browser/services/omniMissionControlSharingService.js';
import {
	AgentTitleBarStatusService,
	IAgentTitleBarStatusService,
} from
	'../workbench/contrib/chat/browser/agentSessions/experiments/agentTitleBarStatusService.js';
import { InstantiationType, registerSingleton } from
	'../platform/instantiation/common/extensions.js';
import {
	IUserDataInitializationService,
	UserDataInitializationService,
} from '../workbench/services/userData/browser/userDataInit.js';
import { SyncDescriptor } from
	'../platform/instantiation/common/descriptors.js';
import { registerSharedProcessRemoteService } from
	'../platform/ipc/electron-browser/services.js';
import {
	CLOUD_SANDBOX_PORT_RELAY_CHANNEL,
	ICloudSandboxPortRelayService,
} from '../platform/agentHost/common/cloudSandboxPortRelay.js';

registerSingleton(
	IUserDataInitializationService,
	new SyncDescriptor(UserDataInitializationService, [[]], true)
);
registerSharedProcessRemoteService(
	ICloudSandboxPortRelayService,
	CLOUD_SANDBOX_PORT_RELAY_CHANNEL
);
registerSingleton(
	IAgentHostService,
	OmniAgentHostService,
	InstantiationType.Delayed
);
registerSingleton(
	IMissionControlSharingService,
	OmniMissionControlSharingService,
	InstantiationType.Delayed
);
registerSingleton(
	IAgentTitleBarStatusService,
	AgentTitleBarStatusService,
	InstantiationType.Delayed
);

//#endregion


//#region --- workbench contributions

import '../workbench/contrib/onboarding/electron-browser/onboardingTryout.contribution.js';
import '../workbench/contrib/logs/electron-browser/logs.contribution.js';
import '../workbench/contrib/telemetry/electron-browser/telemetry.contribution.js';
import '../workbench/contrib/localization/electron-browser/localization.contribution.js';
import '../workbench/contrib/files/electron-browser/fileActions.contribution.js';
import '../workbench/contrib/codeEditor/electron-browser/codeEditor.contribution.js';
import '../workbench/contrib/debug/electron-browser/extensionHostDebugService.js';
import '../workbench/contrib/extensions/electron-browser/extensions.contribution.js';
import '../workbench/contrib/issue/electron-browser/issue.contribution.js';
import '../workbench/contrib/screenshotTool/electron-browser/screenshotTool.contribution.js';
import '../workbench/contrib/surveys/browser/survey.contribution.js';
import '../workbench/contrib/processExplorer/electron-browser/processExplorer.contribution.js';
import '../workbench/contrib/remote/electron-browser/remote.contribution.js';
import '../workbench/contrib/terminal/electron-browser/terminal.contribution.js';
import '../workbench/contrib/themes/browser/themes.test.contribution.js';
import '../workbench/services/themes/electron-browser/themes.contribution.js';
import '../workbench/contrib/userDataSync/electron-browser/userDataSync.contribution.js';
import '../workbench/contrib/tags/electron-browser/workspaceTagsService.js';
import '../workbench/contrib/tags/electron-browser/tags.contribution.js';
import '../workbench/contrib/performance/electron-browser/performance.contribution.js';
import '../workbench/contrib/tasks/electron-browser/taskService.js';
import '../workbench/contrib/externalTerminal/electron-browser/externalTerminal.contribution.js';
import '../workbench/contrib/webview/electron-browser/webview.contribution.js';
import '../workbench/contrib/browserView/electron-browser/browserView.contribution.js';
import '../workbench/contrib/splash/electron-browser/splash.contribution.js';
import '../workbench/contrib/localHistory/electron-browser/localHistory.contribution.js';
import '../workbench/contrib/mergeEditor/electron-browser/mergeEditor.contribution.js';
import '../workbench/contrib/multiDiffEditor/browser/multiDiffEditor.contribution.js';
import '../workbench/contrib/remoteTunnel/electron-browser/remoteTunnel.contribution.js';
import './browser/projectSwitcher/createProjectWorktree.contribution.js';
import './browser/projectSwitcher/renameProjectWorktree.contribution.js';
import './browser/projectSwitcher/projectSwitcher.contribution.js';
import '../workbench/contrib/encryption/electron-browser/encryption.contribution.js';
import '../workbench/contrib/emergencyAlert/electron-browser/emergencyAlert.contribution.js';
import '../workbench/contrib/policyExport/electron-browser/policyExport.contribution.js';
import '../workbench/contrib/keybindingsExport/electron-browser/keybindingsExport.contribution.js';
import '../workbench/contrib/keybindings/electron-browser/systemWideKeybindings.contribution.js';
import './browser/layoutActions.js';
import './browser/omniHost.contribution.js';

//#endregion


export { main } from './electron-browser/omni.main.js';
