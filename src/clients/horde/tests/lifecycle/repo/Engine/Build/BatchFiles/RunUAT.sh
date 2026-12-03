#!/bin/sh
# Stand-in for Unreal's RunUAT.sh, for the Horde lifecycle test (src/clients/horde/tests/lifecycle).
#
# The Horde JobDriver runs "<workspace>/Engine/Build/BatchFiles/RunUAT.sh BuildGraph ..." twice per
# job, and this answers both the way BuildGraph would, without an engine:
#
#   -HordeExport=<file> -ListOnly   Setup: write the graph (one "Compile Game" node, plus a
#                                   "Compile" UGS badge over it) as Horde's export JSON.
#   -SingleNode="Compile Game"      Execute: "compile" (write fake binaries), upload them to the
#                                   changelist as the "binaries" artifact set with the Checkpoint
#                                   CLI, and write the node's output tag manifest.
#
# The compile node holds while $LIFECYCLE_GATE_FILE is set and that file does not exist yet, so a
# test can observe the build as started but not finished. It gives up after 10 minutes.
#
# The CLI and its settings (CHECKPOINT_CLI, CHECKPOINT_DAEMONLESS, CHECKPOINT_DAEMON_BIN) come from
# the Checkpoint workspace materializer. The login is the one the materializer stored when it synced.

set -eu

workspace=$(cd "$(dirname "$0")/../../.." && pwd)

export_file=""
single_node=""
for arg in "$@"; do
  case "$arg" in
    -HordeExport=*) export_file="${arg#-HordeExport=}" ;;
    -SingleNode=*) single_node="${arg#-SingleNode=}" ;;
  esac
done

if [ -n "$export_file" ]; then
  echo "Fake BuildGraph: exporting the graph to $export_file"
  mkdir -p "$(dirname "$export_file")"
  cat > "$export_file" <<'EOF'
{
  "Groups": [
    {
      "Types": ["Lifecycle"],
      "Nodes": [
        {
          "Name": "Compile Game",
          "RunEarly": false,
          "Inputs": [],
          "Outputs": ["#Compile Game"],
          "InputDependencies": [],
          "OrderDependencies": [],
          "Annotations": {}
        }
      ]
    }
  ],
  "Aggregates": [],
  "Labels": [],
  "Badges": [
    { "Name": "Compile", "Change": 0, "Dependencies": "Compile Game" }
  ],
  "Artifacts": []
}
EOF
  exit 0
fi

case "$single_node" in
  "Compile Game") ;;
  "")
    echo "Fake BuildGraph: no -HordeExport or -SingleNode argument in: $*" >&2
    exit 1
    ;;
  *)
    echo "Fake BuildGraph: unknown node '$single_node'" >&2
    exit 1
    ;;
esac

change="${uebp_CL:?uebp_CL is not set; this must run under the Horde JobDriver}"
echo "Fake BuildGraph: compiling the game at changelist $change"

if [ -n "${LIFECYCLE_GATE_FILE:-}" ]; then
  echo "Waiting for $LIFECYCLE_GATE_FILE before finishing the compile"
  waited=0
  while [ ! -e "$LIFECYCLE_GATE_FILE" ]; do
    if [ "$waited" -ge 600 ]; then
      echo "Gave up waiting for $LIFECYCLE_GATE_FILE" >&2
      exit 1
    fi
    sleep 1
    waited=$((waited + 1))
  done
fi

# "Build" the binaries. Their content names the changelist, so a test can tell which build it got.
mkdir -p "$workspace/Game/Binaries/Linux"
printf 'fake game executable built from changelist %s\n' "$change" > "$workspace/Game/Binaries/Linux/LifecycleGame"
printf 'fake game module built from changelist %s\n' "$change" > "$workspace/Game/Binaries/Linux/libLifecycleGame.so"
chmod +x "$workspace/Game/Binaries/Linux/LifecycleGame"

# Attach them to the changelist. With no files named, the CLI collects what teamsync.yaml's
# include patterns for "binaries" select.
cli="${CHECKPOINT_CLI:-checkpoint}"
(cd "$workspace" && "$cli" artifact upload "$change" --type binaries --message "Horde build of changelist $change")

# BuildGraph's output tag manifest. The binaries go to Checkpoint, not to Horde's temp storage, so
# the node reports no files.
manifest_dir="$workspace/Engine/Saved/BuildGraph/Compile Game"
mkdir -p "$manifest_dir"
cat > "$manifest_dir/Tag-Compile Game.xml" <<'EOF'
<?xml version="1.0" encoding="utf-8"?>
<TempStorageFileList xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
  <LocalFiles />
  <ExternalFiles />
  <Blocks />
</TempStorageFileList>
EOF

echo "Fake BuildGraph: compile finished"
