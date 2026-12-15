// The remote-host IPC surfaces, registered together over ONE pair of stores:
// the attach handlers (remote.handler.ts) and the PC rail feeds
// (pcRail.handler.ts). Sharing the instances is what keeps a host paired,
// re-paired or removed on one surface current on the other.

import { registerRemoteHandlers } from './remote.handler';
import { registerPcRailHandlers } from './pcRail.handler';
import { RemoteHostsStore } from '../../remote/RemoteHostsStore';
import { RemoteAttachmentsStore } from '../../remote/RemoteAttachmentsStore';
import * as path from 'path';
import { getWmuxDir } from '../../../daemon/config';
import { createSshAwareFetch, getSshTunnelRegistry } from '../../remote/SshTunnelSupervisor';
import { loadExtraCa, wrapFetchWithCa } from '../../remote/caFetch';
import { reviveHost } from '../../remote/SshBootstrap';
import { runSsh } from '../../remote/sshCommand';

// The registered stores and their fetch, for main's read-only readers of the
// paired PCs (pc.envDiff); null until registered.
let access: { store: RemoteHostsStore; fetchImpl: typeof fetch } | null = null;

export function remoteHostsAccess(): { store: RemoteHostsStore; fetchImpl: typeof fetch } | null {
  return access;
}

export interface RemoteRegistrationDeps {
  registerRemote: typeof registerRemoteHandlers;
  registerPcRail: typeof registerPcRailHandlers;
}

export function registerRemoteSurfaces(
  stores: { store: RemoteHostsStore; attachments: RemoteAttachmentsStore },
  deps: RemoteRegistrationDeps = { registerRemote: registerRemoteHandlers, registerPcRail: registerPcRailHandlers },
): () => void {
  // One fetch for both surfaces: SSH hosts (wmux-ssh://<id>) go through their tunnel.
  // Each tunnel start first brings the host's daemon (and with it web) back if it idled out.
  const sshTunnels = getSshTunnelRegistry(path.join(getWmuxDir(), 'ssh'), (_id, binding) =>
    reviveHost(runSsh, binding.alias, binding.remotePort));
  // Electron's main fetch ignores the OS CA store (and on some lines
  // NODE_EXTRA_CA_CERTS); when an extra-CA bundle is present, trust it for the
  // paired hosts' https origins (see caFetch.ts).
  const extraCa = loadExtraCa();
  const fetchImpl = createSshAwareFetch(extraCa ? wrapFetchWithCa(fetch, extraCa) : fetch, sshTunnels, (id) => stores.store.get(id));
  const disposeRemote = deps.registerRemote({ store: stores.store, attachments: stores.attachments, fetchImpl, sshTunnels });
  const disposePcRail = deps.registerPcRail({ store: stores.store, attachments: stores.attachments, fetchImpl });
  access = { store: stores.store, fetchImpl };
  return () => {
    access = null;
    disposePcRail();
    disposeRemote();
  };
}
