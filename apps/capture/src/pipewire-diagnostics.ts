import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { type VoiceDiagnostic } from './voice-log.js';

const run = promisify(execFile);

interface VolumeProps {
  mute?: boolean;
  volume?: number;
  channelVolumes?: number[];
}

interface PipeWireObject {
  id: number;
  type: string;
  info?: {
    props?: Record<string, unknown>;
    state?: string;
    params?: {
      Props?: VolumeProps[];
      Route?: { index: number; direction: string; device: number; props?: VolumeProps }[];
      Profile?: { name: string }[];
    };
    'output-node-id'?: number;
    'input-node-id'?: number;
  };
}

function volumeFields(props?: VolumeProps) {
  const channels = props?.channelVolumes;
  return {
    muted: props?.mute ?? null,
    volume: props?.volume ?? null,
    channelVolumeMax: channels?.length ? Math.max(...channels) : null,
  };
}

function nodeVolume(node?: PipeWireObject) {
  return volumeFields(
    node?.info?.params?.Props?.find((p) => 'mute' in p || 'volume' in p || 'channelVolumes' in p),
  );
}

function silenced(levels: ReturnType<typeof volumeFields>) {
  return levels.muted === true || levels.volume === 0 || levels.channelVolumeMax === 0;
}

function inspectDeviceOutput(
  graph: PipeWireObject[],
  target: PipeWireObject,
  childPid: number,
  diagnostic?: VoiceDiagnostic,
) {
  // WirePlumber's Bluetooth loopback sink can report unity gain while the
  // headset's active call route has every physical channel at zero.
  const props = target.info?.props;
  const device = graph.find(
    (item) => item.type === 'PipeWire:Interface:Device' && item.id === Number(props?.['device.id']),
  );
  if (!device) return false;
  const routes =
    device.info?.params?.Route?.filter(
      (route) =>
        route.direction === 'Output' && route.device === Number(props?.['card.profile.device']),
    ) ?? [];
  const profile = device.info?.params?.Profile?.[0]?.name;
  const routeVolumes = routes.map((route) => {
    const levels = volumeFields(route.props);
    diagnostic?.('pipewire.playback_device_route', {
      childPid,
      nodeId: target.id,
      deviceId: device.id,
      routeIndex: route.index,
      bluetoothHeadset:
        device.info?.props?.['device.api'] === 'bluez5' &&
        !!profile?.startsWith('headset-head-unit'),
      ...levels,
    });
    return levels;
  });
  return routeVolumes.length > 0 && routeVolumes.every(silenced);
}

export function inspectPlaybackRoute(
  graph: PipeWireObject[],
  childPid: number,
  diagnostic?: VoiceDiagnostic,
) {
  const clients = new Set(
    graph
      .filter(
        (item) =>
          item.type === 'PipeWire:Interface:Client' &&
          Number(item.info?.props?.['application.process.id']) === childPid,
      )
      .map((item) => item.id),
  );
  const stream = graph.find(
    (item) =>
      item.type === 'PipeWire:Interface:Node' &&
      item.info?.props?.['media.class'] === 'Stream/Output/Audio' &&
      clients.has(Number(item.info?.props?.['client.id'])),
  );
  const links = stream
    ? graph.filter(
        (item) =>
          item.type === 'PipeWire:Interface:Link' && item.info?.['output-node-id'] === stream.id,
      )
    : [];
  const streamVolume = nodeVolume(stream);
  diagnostic?.('pipewire.playback_route', {
    childPid,
    nodeId: stream?.id ?? null,
    state: stream?.info?.state ?? null,
    links: links.length,
    activeLinks: links.filter((item) => item.info?.state === 'active').length,
    ...streamVolume,
  });
  const activeOutputs: boolean[] = [];
  for (const targetId of new Set(links.map((link) => link.info?.['input-node-id']))) {
    if (targetId === undefined) continue;
    const target = graph.find((item) => item.id === targetId);
    const targetVolume = nodeVolume(target);
    diagnostic?.('pipewire.playback_target', {
      childPid,
      nodeId: targetId,
      state: target?.info?.state ?? null,
      ...targetVolume,
    });
    const deviceSilenced = target
      ? inspectDeviceOutput(graph, target, childPid, diagnostic)
      : false;
    if (links.some(({ info }) => info?.['input-node-id'] === targetId && info.state === 'active')) {
      activeOutputs.push(silenced(targetVolume) || deviceSilenced);
    }
  }
  if (silenced(streamVolume)) return true;
  return activeOutputs.length ? activeOutputs.every(Boolean) : undefined;
}

export async function probePlaybackRoute(
  childPid: number,
  env: NodeJS.ProcessEnv,
  diagnostic?: VoiceDiagnostic,
  signal?: AbortSignal,
) {
  // Give the session manager time to link a newly started player.
  try {
    await delay(150, undefined, { signal });
    const { stdout } = await run('pw-dump', {
      env,
      signal,
      timeout: 1500,
      maxBuffer: 8 * 1024 * 1024,
    });
    return inspectPlaybackRoute(JSON.parse(stdout) as PipeWireObject[], childPid, diagnostic);
  } catch (error) {
    if (signal?.aborted) return undefined;
    const code = (error as NodeJS.ErrnoException).code;
    diagnostic?.('pipewire.route_probe_failed', {
      childPid,
      code: typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : null,
    });
    return undefined;
  }
}
