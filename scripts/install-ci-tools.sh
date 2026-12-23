#!/usr/bin/env bash
# Linux x64 GitHub-hosted runners. Verify release assets before extraction.
set -euo pipefail
dest="${RUNNER_TEMP:?}/security-bin"
mkdir -p "$dest"
for tool in "$@"; do
  case "$tool" in
    actionlint)
      url=https://github.com/rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_linux_amd64.tar.gz
      digest=8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8
      ;;
    zizmor)
      url=https://github.com/zizmorcore/zizmor/releases/download/v1.33.1/zizmor-x86_64-unknown-linux-gnu.tar.gz
      digest=3e6a301c7a820a2501915f5a9de8c0486da82bdec7965f068477538a98743d43
      ;;
    syft)
      url=https://github.com/anchore/syft/releases/download/v1.58.0/syft_1.58.0_linux_amd64.tar.gz
      digest=8bf6b1b9f1cd0b9eaca595f8f4b45f5d2815850a5b0f78d31fac0023772d24e8
      ;;
    trivy)
      url=https://github.com/aquasecurity/trivy/releases/download/v0.77.0/trivy_0.77.0_Linux-64bit.tar.gz
      digest=c9504e6ff8184b91e8e7266c84ad8538f76347f1e5488e07cb083855883cd9a6
      ;;
    gitleaks)
      url=https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz
      digest=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
      ;;
    *) echo "Unknown tool: $tool" >&2; exit 1 ;;
  esac
  archive="$RUNNER_TEMP/$tool.tar.gz"
  curl --fail --silent --show-error --location --retry 3 "$url" -o "$archive"
  echo "$digest  $archive" | sha256sum --check
  tar -xzf "$archive" -C "$dest" "$tool"
done
echo "$dest" >> "$GITHUB_PATH"
