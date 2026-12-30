#!/bin/sh
# Installs swarmpeer for the user who runs this, or brings it up to date. It needs no special rights.
(
    set -eu
    case "$(uname -s)-$(uname -m)" in
        Darwin-arm64) name=swarmpeer-macos-arm64 sum={{swarmpeer-macos-arm64}} ;;
        Linux-x86_64 | Linux-amd64) name=swarmpeer-linux-x64 sum={{swarmpeer-linux-x64}} ;;
        Linux-aarch64 | Linux-arm64) name=swarmpeer-linux-arm64 sum={{swarmpeer-linux-arm64}} ;;
        *)
            echo "There is no swarmpeer for this system: $(uname -s) $(uname -m)" >&2
            exit 1
            ;;
    esac
    if [ "$(uname -s)" = Darwin ] && [ "$(uname -r | cut -d. -f1)" -lt 24 ]; then
        echo 'swarmpeer needs macOS 15 or later.' >&2
        exit 1
    fi
    folder=$HOME/.local/bin
    mkdir -p "$folder"
    new=$(mktemp "$folder/swarmpeer.XXXXXX")
    trap 'rm -f "$new"' EXIT
    curl -fsSL --retry 2 "{{address}}/$name" -o "$new"
    if command -v sha256sum >/dev/null; then got=$(sha256sum "$new"); else got=$(shasum -a 256 "$new"); fi
    if [ "${got%% *}" != "$sum" ]; then
        echo 'The download is damaged, or a new version is just being published. Try again in a few minutes.' >&2
        exit 1
    fi
    chmod 755 "$new"
    mv -f "$new" "$folder/swarmpeer"
    "$folder/swarmpeer" install
)
