#!/bin/sh
# Stand-in for Unreal's RunUAT.sh, for the Horde lifecycle test (src/clients/horde/tests/lifecycle).
# It lives in the engine repo, which the project links to; the stream's enginePath points Horde at
# it, and the job's working directory is the project workspace.
#
# The Horde JobDriver runs "<workspace>/<enginePath>/Build/BatchFiles/RunUAT.sh BuildGraph ..." once
# to export the graph and once per node, and this answers each the way BuildGraph would, without
# an engine:
#
#   -HordeExport=<file> -ListOnly   Setup: write the graph: "Compile Game", then "Run Tests" after
#                                   it, with a "Compile" badge over the first and "Tests" over the
#                                   second.
#   -SingleNode="Compile Game"      "Compile" (write fake binaries) and upload them to the
#                                   changelist as the "binaries" artifact set with the Checkpoint
#                                   CLI.
#   -SingleNode="Run Tests"         Log a test warning (so the Tests badge ends as WARNING).
#
# The test steers each changelist's build with files named "$LIFECYCLE_GATE_FILE.<CL>.<name>":
#
#   .hold    The compile holds twice: before compiling until ".go" exists (a build that has
#            started, nothing uploaded), and after uploading until ".finish" exists (binaries
#            attached, badge still STARTING). Each hold gives up after 10 minutes. Without .hold
#            the compile runs straight through.
#   .fail    The compile fails after uploading, as a build that breaks in a later step would.
#
# A project with Game/Plugins/NewPlugin also gets libNewPlugin.so, so a test can see a binary set
# grow, and a sync back to an older set remove it. Every build also needs the shared plugin (a
# required nested link at Game/Plugins/SharedPlugin) and builds libSharedPlugin.so from it.
#
# The CLI and its settings (CHECKPOINT_CLI, CHECKPOINT_DAEMONLESS, CHECKPOINT_DAEMON_BIN,
# CHECKPOINT_WORKSPACE) come from the Checkpoint workspace materializer. The login is the one the
# materializer stored when it synced.

set -eu

engine_root=$(cd "$(dirname "$0")/../../.." && pwd)
# The project workspace: the materializer says where, and it is also the job's working directory.
project="${CHECKPOINT_WORKSPACE:-$PWD}"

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
        },
        {
          "Name": "Run Tests",
          "RunEarly": false,
          "Inputs": [],
          "Outputs": ["#Run Tests"],
          "InputDependencies": ["Compile Game"],
          "OrderDependencies": ["Compile Game"],
          "Annotations": {}
        }
      ]
    }
  ],
  "Aggregates": [],
  "Labels": [],
  "Badges": [
    { "Name": "Compile", "Change": 0, "Dependencies": "Compile Game" },
    { "Name": "Tests", "Change": 0, "Dependencies": "Run Tests" }
  ],
  "Artifacts": []
}
EOF
  exit 0
fi

change="${uebp_CL:?uebp_CL is not set; this must run under the Horde JobDriver}"
control="${LIFECYCLE_GATE_FILE:-}"

# Holds until the named file exists. Only when the test asked for holds on this changelist.
hold_until() {
  [ -n "$control" ] && [ -e "$control.$change.hold" ] || return 0
  echo "Waiting for $1 ($2)"
  waited=0
  while [ ! -e "$1" ]; do
    if [ "$waited" -ge 600 ]; then
      echo "Gave up waiting for $1" >&2
      exit 1
    fi
    sleep 1
    waited=$((waited + 1))
  done
}

# BuildGraph's output tag manifest for a node. Outputs go to Checkpoint, not Horde's temp storage,
# so it lists no files.
write_manifest() {
  manifest_dir="$engine_root/Engine/Saved/BuildGraph/$1"
  mkdir -p "$manifest_dir"
  cat > "$manifest_dir/Tag-$1.xml" <<'EOF'
<?xml version="1.0" encoding="utf-8"?>
<TempStorageFileList xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
  <LocalFiles />
  <ExternalFiles />
  <Blocks />
</TempStorageFileList>
EOF
}

case "$single_node" in
  "Compile Game")
    echo "Fake BuildGraph: compiling the game at changelist $change with engine $(cat "$engine_root/Engine/Build/Build.version")"
    hold_until "$control.$change.go" "before compiling"

    # "Build" the binaries. Their content names the changelist, engine, and shared plugin, and
    # whether the source art was on this machine, so a test can tell which build it got and what
    # the agent synced. The plugin is a required nested link, so a missing one fails the build.
    engine_version=$(cat "$engine_root/Engine/Build/Build.version")
    plugin_dir="$project/Game/Plugins/SharedPlugin"
    if [ ! -f "$plugin_dir/Version.txt" ]; then
      echo "Error: the shared plugin is missing from $plugin_dir" >&2
      exit 1
    fi
    plugin_version=$(cat "$plugin_dir/Version.txt")
    if [ -d "$project/Art" ] && [ -n "$(ls -A "$project/Art" 2>/dev/null)" ]; then art="present"; else art="absent"; fi
    mkdir -p "$project/Game/Binaries/Linux"
    printf 'fake game executable built from changelist %s with %s and %s (source art %s)\n' "$change" "$engine_version" "$plugin_version" "$art" > "$project/Game/Binaries/Linux/LifecycleGame"
    printf 'fake plugin module built from %s\n' "$plugin_version" > "$project/Game/Binaries/Linux/libSharedPlugin.so"
    printf 'fake game module built from changelist %s\n' "$change" > "$project/Game/Binaries/Linux/libLifecycleGame.so"
    chmod +x "$project/Game/Binaries/Linux/LifecycleGame"
    if [ -d "$project/Game/Plugins/NewPlugin" ]; then
      printf 'fake plugin module built from changelist %s\n' "$change" > "$project/Game/Binaries/Linux/libNewPlugin.so"
    else
      rm -f "$project/Game/Binaries/Linux/libNewPlugin.so"
    fi

    # Attach them to the changelist. With no files named, the CLI collects what teamsync.yaml's
    # include patterns for "binaries" select.
    cli="${CHECKPOINT_CLI:-checkpoint}"
    (cd "$project" && "$cli" artifact upload "$change" --type binaries --message "Horde build of changelist $change")

    # A real build keeps going after the compile uploads (cook, package, tests), so the binaries sit
    # on the changelist while its Compile badge is still STARTING.
    hold_until "$control.$change.finish" "after uploading, before finishing"
    if [ -n "$control" ] && [ -e "$control.$change.fail" ]; then
      echo "Error: the build of changelist $change failed after uploading its binaries" >&2
      exit 1
    fi

    write_manifest "Compile Game"
    echo "Fake BuildGraph: compile finished"
    ;;
  "Run Tests")
    echo "Fake BuildGraph: running the game's tests at changelist $change"
    # A warning in Unreal's log format, which Horde's log parser turns into a Warnings outcome.
    echo "LogAutomationTest: Warning: LifecycleGame.Flaky passed on its second attempt"
    write_manifest "Run Tests"
    echo "Fake BuildGraph: tests finished"
    ;;
  "")
    echo "Fake BuildGraph: no -HordeExport or -SingleNode argument in: $*" >&2
    exit 1
    ;;
  *)
    echo "Fake BuildGraph: unknown node '$single_node'" >&2
    exit 1
    ;;
esac
