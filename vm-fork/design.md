# Rejected alternatives

Why [VM threads](../docs/internals/18_vm-threads.md) are built the way they are.

Each was weighed before v1. Revisit one only when its reason no longer holds; open work is in the
[roadmap](roadmap.md).

- **E2B or Kata Containers instead of raw Firecracker.** Both expect root-run infrastructure (E2B's
  orchestrator, Kata's containerd) and give the guest a TAP network device, the opposite of the
  no-NIC guest behind our own proxy. libkrun runs rootless with vsock networking (TSI), but offers
  weaker policy hooks than a proxy we own. E2B's snapshot templates and its guest agent `envd` are
  the references for fast starts and a T3 guest agent.
- **A guest network device (TAP and NAT).** It needs root or `CAP_NET_ADMIN`, reaches the host and
  LAN unless every path is firewalled, and filters by IP address instead of host name.
- **A userspace network stack over vsock** (the `gvisor-tap-vsock` approach). It gives full TCP and
  UDP without root, at the cost of another component, guest network setup, and host-name filtering
  through DNS or SNI inspection. It is the upgrade path if proxy-only networking proves too
  limiting, behind the same host-side policy.
- **A shared workspace folder** (NFS, SSHFS; Firecracker has no virtiofs). Live sharing would be a
  large hole. The guest starts from the read-only project layer and fetches over the git route,
  and the host sees the work when it is pushed.
- **Per-thread disk copies for workspaces** (reflinks, or a full copy of a template disk). Reflinks
  need btrfs or XFS, and Ubuntu installs ext4, also under its disk encryption. A full copy costs a
  whole checkout per thread. A shared read-only project layer under an overlay in the guest works
  on any host file system.
- **Block-level layering** (qcow2 backing files, dm-snapshot, a vhost-user-blk backend).
  Firecracker takes raw files only, dm-snapshot needs root, and a block backend adds a component to
  every disk read. A file-level layer can also be built from exactly what the git route serves.
- **Building project layers in a VM.** The build reads only the host repository through upload-pack,
  as the git route does, with no config, hooks or filters. A VM would add a boot to every build and
  protect nothing the route doesn't already expose.
- **Compacting data disks on the host** (`e2fsck -E discard`, `zerofree`, hole punching). It parses
  a file system the guest wrote, with host tools, as the server's user. Compaction has to happen in
  the guest.
- **A mirror of the remote for the git route.** Serving the project's own `.git` needs no fetch
  credentials or mirror upkeep, works for projects without a remote, and lets a thread start from
  unpushed local commits.
- **A custom guest agent for exec, PTYs and files.** sshd over vsock needed no guest code to prove
  isolation, and `VmRuntime` hides the transport so an agent can replace it.
- **The jailer.** It must be started as root. Firecracker runs as the server's user with its own
  seccomp filters; the jailer is a later opt-in.
- **Keeping VMs running across server restarts.** The proxy socket and every ssh session end with
  the server, so the turn in flight needs the resume path either way, and a VM with no server has
  nothing to idle-stop it. The server stop hibernates every VM instead, sessions or not
  ([hibernation.md](hibernation.md)): a diff snapshot writes only the pages the guest touched, a
  restore resets vsock just as the restart did, and a snapshot whose Firecracker or image changed
  cold-boots.
