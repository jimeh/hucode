/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { constObservable } from '../../../base/common/observable.js';
import type { IMissionControlSharingService } from
	'../../../platform/agentHost/common/missionControlEnvironment.js';

/**
 * GitHub environment sharing as the Omni shell sees it: never shared. The
 * shell omits the remote Agent Host integration that registers the real
 * service, while shell contributions such as Remote Tunnel Access still
 * inject it. Hosted workbenches register the real service.
 */
export class OmniMissionControlSharingService implements IMissionControlSharingService {

	declare readonly _serviceBrand: undefined;

	readonly state = constObservable<'disabled' | 'connecting' | 'enabled'>('disabled');
	readonly enabled = constObservable(false);
	readonly nextToDevTunnel = constObservable(false);
	readonly accountId = undefined;
	readonly environmentName = constObservable<string | undefined>(undefined);

	async setEnvironmentName(): Promise<void> {
		throw unavailableInOmniShell();
	}

	async setEnabled(): Promise<void> {
		throw unavailableInOmniShell();
	}

	setProjectFolders(): void { }
}

function unavailableInOmniShell(): Error {
	return new Error(
		'GitHub environment sharing is not available in the Omni shell.'
	);
}
