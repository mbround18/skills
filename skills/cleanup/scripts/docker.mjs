// What docker holds for one folder. Compose labels a container with the folder it
// was started from, but a network or volume only with its project's name, so those
// are linked to a folder through that project's containers, never by their own name.

import { spawnSync } from "node:child_process";

const LABEL = "com.docker.compose.project";
const DIR_LABEL = `${LABEL}.working_dir`;

export function docker(...args) {
  const r = spawnSync("docker", args, { encoding: "utf8", maxBuffer: 64 << 20 });
  return { ok: r.status === 0, missing: r.error?.code === "ENOENT", stdout: r.stdout ?? "", stderr: (r.stderr ?? "").trim() };
}

const ids = (...args) => docker(...args).stdout.split("\n").filter(Boolean);

/** `docker <kind> inspect`, without the ones that went away in the meantime. */
function inspect(kind, names, ...flags) {
  if (!names.length) return [];
  try {
    return JSON.parse(docker(kind, "inspect", ...flags, ...names).stdout);
  } catch {
    return [];
  }
}

/** Every container compose started, or a note when docker can't be asked. */
export function composeContainers() {
  const r = docker("ps", "-aq", "--no-trunc", "--filter", `label=${DIR_LABEL}`);
  if (r.missing) return { containers: [] };
  if (!r.ok) return { containers: [], note: `Docker didn't answer, so containers, networks and volumes weren't checked: ${r.stderr.split("\n")[0]}` };
  const containers = inspect("container", r.stdout.split("\n").filter(Boolean)).map((c) => ({
    id: c.Id,
    name: c.Name.replace(/^\//, ""),
    folder: c.Config.Labels[DIR_LABEL],
    project: c.Config.Labels[LABEL],
    running: Boolean(c.State.Running),
    started: c.State.StartedAt,
    volumes: (c.Mounts ?? []).filter((m) => m.Type === "volume").map((m) => m.Name),
  }));
  return { containers };
}

/** Bytes each container wrote on top of its image. */
export function containerSizes(list) {
  return new Map(inspect("container", list, "--size").map((c) => [c.Id, c.SizeRw]));
}

export function projectNetworks(project) {
  return inspect("network", ids("network", "ls", "-q", "--no-trunc", "--filter", `label=${LABEL}=${project}`))
    .filter((n) => n.Labels?.[LABEL] === project)
    .map((n) => ({ id: n.Id, name: n.Name, attached: Object.keys(n.Containers ?? {}) }));
}

export function projectVolumes(project) {
  return ids("volume", "ls", "-q", "--filter", `label=${LABEL}=${project}`);
}

/** The volumes called `names`, each with the containers that mount it, running or not. */
export function volumes(names) {
  return inspect("volume", names).map((v) => ({
    name: v.Name,
    created: v.CreatedAt,
    project: v.Labels?.[LABEL],
    anonymous: v.Labels?.["com.docker.volume.anonymous"] !== undefined,
    users: ids("ps", "-aq", "--no-trunc", "--filter", `volume=${v.Name}`),
  }));
}

const UNIT = { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12 };

export function volumeSizes() {
  const r = docker("system", "df", "-v", "--format", "{{json .Volumes}}");
  try {
    return new Map(
      JSON.parse(r.stdout).map((v) => {
        const m = /^([\d.]+)\s*([kmgt]?b)$/i.exec(v.Size);
        return [v.Name, m ? Math.round(Number(m[1]) * UNIT[m[2].toLowerCase()]) : undefined];
      }),
    );
  } catch {
    return new Map();
  }
}
