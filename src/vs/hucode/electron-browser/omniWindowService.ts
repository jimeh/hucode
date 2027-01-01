/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// This historical path is the stable desktop Hucode composition root; despite
// its name, it owns registration side effects rather than a broad service.
// Every desktop renderer entrypoint (workbench, Omni shell, and Agents window)
// imports it, because Hucode patches to shared desktop services such as
// WorkbenchHostService depend on these registrations in every window kind.
import '../../platform/projectManager/electron-browser/projectManagerService.js';
import '../../workbench/electron-browser/hucodeConfiguration.contribution.js';
import './hostedOmniDesktopWindowCenter.contribution.js';
import './hostedShellServiceAdapter.js';
import './hostedWorkbenchLiveness.contribution.js';
import './hucodeClipboardService.js';
import './migration/editorMigrationSourceService.js';
import '../browser/migration/editorMigrationApplyService.js';
import '../browser/migration/editorMigrationPlanningService.js';
import './shellControllerServiceAdapter.js';
