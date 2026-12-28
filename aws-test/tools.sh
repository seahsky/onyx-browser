# Source this file. It puts pinned Node and crane first in PATH, because CloudShell does not state its Node version and has no crane.
# crane builds and pushes a container image without Docker. CloudShell gives Docker only limited space.
TOOLS=/tmp/onyx-tools
case $(uname -sm) in
  "Linux x86_64") NODE=linux-x64 NODE_SUM=dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937
                  CRANE=Linux_x86_64 CRANE_SUM=0ab7a1d6932a213aed964ce97666c3077fe691c8606413674a8b3e0b9ec4cda0 ;;
  "Darwin arm64") NODE=darwin-arm64 NODE_SUM=a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14
                  CRANE=Darwin_arm64 CRANE_SUM=2231fc8df8806d20d680ff1225db44e095a55dd6ac1ae8eced4faf4b278b78fb ;;
  "Darwin x86_64") NODE=darwin-x64 NODE_SUM=584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272
                  CRANE=Darwin_x86_64 CRANE_SUM=6fedd06a648c11335f0e8b9547e4783002c30e9336047fec292942cd518bb799 ;;
  *) echo "This needs Linux x86_64 or macOS. This machine is $(uname -sm)."; exit 1 ;;
esac

fetch() {
  local url=$1 expected=$2 folder=$3 drop_levels=$4 sum
  [ -d "$folder" ] && return
  mkdir -p "$TOOLS"
  curl -fsSL -o "$folder.tar.gz" "$url"
  if command -v sha256sum >/dev/null; then sum=$(sha256sum "$folder.tar.gz"); else sum=$(shasum -a 256 "$folder.tar.gz"); fi
  [ "${sum%% *}" = "$expected" ] || { echo "Wrong checksum for $url"; exit 1; }
  # The folder gets its final name last, so a stopped download is never taken for a finished one.
  rm -rf "$folder.part"; mkdir "$folder.part"; tar -xzf "$folder.tar.gz" -C "$folder.part" --strip-components="$drop_levels"; mv "$folder.part" "$folder"; rm "$folder.tar.gz"
}
fetch "https://nodejs.org/dist/v24.24.0/node-v24.24.0-$NODE.tar.gz" $NODE_SUM "$TOOLS/node" 1
fetch "https://github.com/google/go-containerregistry/releases/download/v0.22.1/go-containerregistry_$CRANE.tar.gz" $CRANE_SUM "$TOOLS/crane" 0
# The home folder of CloudShell holds only 1 GB, so the npm downloads go here too.
export npm_config_cache="$TOOLS/npm" npm_config_update_notifier=false
export PATH="$TOOLS/node/bin:$TOOLS/crane:$PATH"
