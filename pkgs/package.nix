{
  lib,
  stdenv,
  fetchurl,
  buildFHSEnv,
  autoPatchelfHook,
  makeDesktopItem,
  copyDesktopItems,
  makeWrapper,
  writeShellScript,
  runCommand,
  asar,
  bash,
  alsa-lib,
  at-spi2-atk,
  at-spi2-core,
  atk,
  cairo,
  chromium,
  cups,
  dbus,
  expat,
  glib,
  gsettings-desktop-schemas,
  gtk3,
  libdrm,
  libgbm,
  libglvnd,
  libnotify,
  libpulseaudio,
  pipewire,
  libsecret,
  libuuid,
  libxkbcommon,
  nspr,
  nss,
  pango,
  systemdLibs,
  vulkan-loader,
  libx11,
  libxscrnsaver,
  libxcomposite,
  libxcursor,
  libxdamage,
  libxext,
  libxfixes,
  libxi,
  libxrandr,
  libxrender,
  libxtst,
  libxcb,
  libxshmfence,
  libxkbfile,
  zlib,
  _7zz,
  darwin,
  callPackage,
  # Backend the no-FHS IDE spawns in place of the agy binary it would download
  google-antigravity-cli ? callPackage ./cli.nix { },
  appType,
  useFHS ? true,
  useUserProfile ? (
    if useSystemChromeProfile != null then
      lib.warn "google-antigravity: useSystemChromeProfile is deprecated; use useUserProfile instead." useSystemChromeProfile
    else
      true
  ),
  useSystemChromeProfile ? null,
  google-chrome ? null,
  browserPkg ? (
    if stdenv.hostPlatform.isAarch64 && stdenv.hostPlatform.isLinux then chromium else google-chrome
  ),
  # Pointing a browser at another browser's profile can corrupt it, so only
  # default the directory for browsers whose location is known.
  browserProfileDir ? (
    {
      google-chrome = "$HOME/.config/google-chrome";
      chromium = "$HOME/.config/chromium";
      ungoogled-chromium = "$HOME/.config/chromium";
      brave = "$HOME/.config/BraveSoftware/Brave-Browser";
      vivaldi = "$HOME/.config/vivaldi";
    }
    .${lib.getName browserPkg} or (throw ''
      google-antigravity: no default profile directory known for ${lib.getName browserPkg}.
      Set browserProfileDir, or useUserProfile = false to not use a profile.
    '')
  ),
  extraBwrapArgs ? [ ],
  srcOverride ? null,
}:
let
  isIde = appType == "Antigravity IDE";

  versions = builtins.fromJSON (builtins.readFile ../artifacts/versions.json);

  system = stdenv.hostPlatform.system;

  platformInfo =
    versions.${appType}.${system} or (throw "Unsupported system for Antigravity ${appType}: ${system}");

  finalUrl = platformInfo.url;
  finalHash = platformInfo.hash;

  version =
    let
      match = builtins.match ".*/([0-9]+\\.[0-9]+\\.[0-9]+-[0-9]+)/.*" finalUrl;
    in
    if match != null then builtins.elemAt match 0 else "unknown";

  pname = if isIde then "google-antigravity-ide" else "google-antigravity2";
  desktopName = if isIde then "Google Antigravity IDE" else "Google Antigravity";
  # For the IDE, launch through the bundled CLI launcher (bin/antigravity-ide)
  # rather than the top-level Electron binary. The launcher runs the app via
  # resources/app/out/cli.js, which hands the arguments to a running or newly
  # spawned detached window and returns, so `antigravity-ide <FOLDER>` gives the
  # shell back instead of blocking it (v1 behaviour; see issue #55). The base app
  # tarball ships no bin/ launcher and no cli.js, so it keeps exec'ing its binary.
  binaryRelPath = if isIde then "bin/antigravity-ide" else "antigravity-app";
  desktopIcon = if isIde then "antigravity-ide" else "antigravity";
  startupWMClass = if isIde then "Antigravity IDE" else "Antigravity";

  browserExe = lib.getExe browserPkg;
  browserCommand = baseNameOf browserExe;

  finalSrc =
    if srcOverride != null then
      srcOverride
    else
      fetchurl {
        url = finalUrl;
        sha256 = finalHash;
      };

  # Create a browser wrapper
  browserScript = writeShellScript "google-chrome-stable" ''
    set -euo pipefail

    # Prefer the system-installed browser: it is the version that last wrote
    # the user's profile, and this flake's nixpkgs pin can lag well behind it.
    browser_cmd="/run/current-system/sw/bin/${browserCommand}"

    if [ ! -x "$browser_cmd" ]; then
      browser_cmd="${browserExe}"
    fi

    exec "$browser_cmd" \
      ${lib.optionalString useUserProfile ''--user-data-dir="${browserProfileDir}" --profile-directory=Default''} \
      "$@"
  '';

  # Antigravity attaches to a running browser through the DevToolsActivePort
  # file in Google Chrome's config directory. When the configured profile
  # lives elsewhere, link its port file there. Run from the app launchers so
  # the link exists before the app looks for it. A real port file left there
  # by Google Chrome is never replaced.
  linkDevToolsPort = lib.optionalString useUserProfile ''
    chrome_dir="''${XDG_CONFIG_HOME:-$HOME/.config}/google-chrome"
    if [ "${browserProfileDir}" != "$chrome_dir" ]; then
      port_link="$chrome_dir/DevToolsActivePort"
      if [ -L "$port_link" ] || [ ! -e "$port_link" ]; then
        mkdir -p "$chrome_dir"
        ln -sfn "${browserProfileDir}/DevToolsActivePort" "$port_link"
      else
        echo "antigravity: $port_link is owned by another browser, not linking it to ${browserProfileDir}" >&2
      fi
    fi
  '';

  # Package containing google-chrome-stable wrapper and google-chrome symlink
  chrome-wrapper = runCommand "antigravity-browser-wrapper" { } ''
    mkdir -p $out/bin
    ln -s ${browserScript} $out/bin/google-chrome-stable
    ln -s ${browserScript} $out/bin/google-chrome
  '';

  # Libraries loaded via dlopen() at runtime
  dlopenLibs = [
    libglvnd
    vulkan-loader
    systemdLibs
    libnotify
    libsecret
    libpulseaudio
  ];

  # Libraries linked normally (resolved by autoPatchelf via rpath)
  linkedLibs = [
    alsa-lib
    at-spi2-atk
    at-spi2-core
    atk
    cairo
    cups
    dbus
    expat
    glib
    gtk3
    libdrm
    libgbm
    libuuid
    libxkbcommon
    nspr
    nss
    pango
    stdenv.cc.cc.lib
    libx11
    libxscrnsaver
    libxcomposite
    libxcursor
    libxdamage
    libxext
    libxfixes
    libxi
    libxrandr
    libxrender
    libxtst
    libxcb
    libxshmfence
    libxkbfile
    zlib
  ];

  runtimeLibs = linkedLibs ++ dlopenLibs;

  desktopItem = makeDesktopItem {
    name = desktopIcon;
    desktopName = desktopName;
    comment = "Next-generation agentic IDE";
    exec = "${desktopIcon} %U";
    icon = desktopIcon;
    categories = [
      "Development"
      "IDE"
    ];
    startupNotify = true;
    inherit startupWMClass;
    mimeTypes = [
      "x-scheme-handler/antigravity"
    ];
  };

  meta = with lib; {
    description = desktopName;
    homepage = "https://antigravity.google";
    license = licenses.unfree;
    platforms = platforms.linux ++ platforms.darwin;
    maintainers = [ ];
    mainProgram = desktopIcon;
  };

  # ── FHS variant (default for Linux) ────────────────────────

  # Extract the upstream tarball without modification
  antigravity-unwrapped = stdenv.mkDerivation {
    inherit pname version;
    src = finalSrc;

    dontBuild = true;
    dontConfigure = true;
    dontPatchELF = true;
    dontStrip = true;

    nativeBuildInputs = [ asar ];

    postPatch = ''
      packed="resources/app/node_modules.asar"
      unpacked="resources/app/node_modules"
      if [ -f "$packed" ]; then
        asar extract "$packed" "$unpacked"
        if [ -f "$unpacked/@vscode/sudo-prompt/index.js" ]; then
          substituteInPlace $unpacked/@vscode/sudo-prompt/index.js \
            --replace-fail "/usr/bin/pkexec" "/run/wrappers/bin/pkexec" \
            --replace-fail "/bin/bash" "${bash}/bin/bash"
        fi
        rm -rf "$packed"
        ln -rs "$unpacked" "$packed"
      elif [ -d "$unpacked" ]; then
        if [ -f "$unpacked/@vscode/sudo-prompt/index.js" ]; then
          substituteInPlace $unpacked/@vscode/sudo-prompt/index.js \
            --replace-fail "/usr/bin/pkexec" "/run/wrappers/bin/pkexec" \
            --replace-fail "/bin/bash" "${bash}/bin/bash"
        fi
      fi
    '';

    unpackPhase = ''
      tar -xzf $src
      for d in *; do
        if [ -d "$d" ]; then
          cd "$d"
          break
        fi
      done
    '';

    installPhase = ''
      runHook preInstall

      mkdir -p $out/lib/${pname}
      cp -r ./* $out/lib/${pname}/

      # Provide a dummy tunnel script to avoid ENOENT errors when running 'antigravity tunnel'
      mkdir -p $out/lib/${pname}/resources/bin
      cat <<'EOF' > $out/lib/${pname}/resources/bin/antigravity-tunnel
      #!/usr/bin/env bash
      echo "Remote tunneling is not supported in the Linux package of Google Antigravity because the required proprietary binary is not bundled." >&2
      exit 1
      EOF
      chmod +x $out/lib/${pname}/resources/bin/antigravity-tunnel

      runHook postInstall
    '';

    inherit meta;
  };

  # FHS environment for running Antigravity
  fhs = buildFHSEnv {
    name = "${pname}-fhs";
    targetPkgs =
      pkgs:
      runtimeLibs
      ++ [
        pkgs.udev
        pkgs.libudev0-shim
        browserPkg
        # google-chrome ships the same bin names; the wrapper must win
        (lib.hiPrio chrome-wrapper)
      ];

    extraBwrapArgs = [
      "--bind-try /etc/nixos/ /etc/nixos/"
      "--ro-bind-try /etc/xdg/ /etc/xdg/"
      "--ro-bind-try /etc/nixpkgs/ /etc/nixpkgs/"
    ]
    ++ extraBwrapArgs;

    runScript = writeShellScript "${pname}-wrapper" ''
      # Set Chrome paths to use our wrapper that forces user profile
      # This ensures extensions installed in user's Chrome profile are available
      export CHROME_BIN=${chrome-wrapper}/bin/google-chrome-stable
      export CHROME_PATH=${chrome-wrapper}/bin/google-chrome-stable

      # Fallback for ALSA plugin discovery. On NixOS with
      # services.pipewire.alsa.enable, /etc/alsa/conf.d already points
      # alsa-lib at the plugin by absolute path and this is unused; it only
      # matters where that config is absent. Never overrides an existing value.
      export ALSA_PLUGIN_DIR="''${ALSA_PLUGIN_DIR:-${pipewire}/lib/alsa-lib}"

      ${linkDevToolsPort}
      exec ${antigravity-unwrapped}/lib/${pname}/${binaryRelPath} ${lib.optionalString isIde "--user-data-dir=$HOME/.antigravity-ide"} "$@"
    '';

    inherit meta;
  };

  fhs-package = stdenv.mkDerivation {
    inherit pname version meta;

    dontUnpack = true;
    dontBuild = true;

    nativeBuildInputs = [
      copyDesktopItems
      asar
    ];

    desktopItems = [ desktopItem ];

    installPhase = ''
      runHook preInstall

      mkdir -p $out/bin
      ln -s ${fhs}/bin/${pname}-fhs $out/bin/${desktopIcon}

      # Install icon from the app resources
      mkdir -p $out/share/pixmaps $out/share/icons/hicolor/1024x1024/apps
      if [ -f "${antigravity-unwrapped}/lib/${pname}/resources/app.asar" ]; then
        asar extract ${antigravity-unwrapped}/lib/${pname}/resources/app.asar temp_extracted
        cp temp_extracted/icon.png $out/share/pixmaps/${desktopIcon}.png
        cp temp_extracted/icon.png $out/share/icons/hicolor/1024x1024/apps/${desktopIcon}.png
        rm -rf temp_extracted
      elif [ -f "${antigravity-unwrapped}/lib/${pname}/resources/app/resources/linux/code.png" ]; then
        cp ${antigravity-unwrapped}/lib/${pname}/resources/app/resources/linux/code.png $out/share/pixmaps/${desktopIcon}.png
        cp ${antigravity-unwrapped}/lib/${pname}/resources/app/resources/linux/code.png $out/share/icons/hicolor/1024x1024/apps/${desktopIcon}.png
      fi

      runHook postInstall
    '';
  };

  # ── Non-FHS variant (Linux) ────────────────────────────────
  # Uses autoPatchelfHook instead of buildFHSEnv.
  # This avoids the bubblewrap sandbox that sets the kernel
  # "no new privileges" flag, which prevents sudo from working
  # in the integrated terminal.

  no-fhs-package = stdenv.mkDerivation {
    inherit pname version meta;
    src = finalSrc;

    nativeBuildInputs = [
      autoPatchelfHook
      makeWrapper
      copyDesktopItems
      asar
    ];

    buildInputs = runtimeLibs;

    runtimeDependencies = dlopenLibs;

    # Optional deps from the bundled Microsoft Authentication extension
    autoPatchelfIgnoreMissingDeps = [
      "libwebkit2gtk-4.1.so.0"
      "libsoup-3.0.so.0"
      "libcurl.so.4"
      "libcrypto.so.3"
    ];

    dontBuild = true;
    dontConfigure = true;

    postPatch = ''
      packed="resources/app/node_modules.asar"
      unpacked="resources/app/node_modules"
      if [ -f "$packed" ]; then
        asar extract "$packed" "$unpacked"
        if [ -f "$unpacked/@vscode/sudo-prompt/index.js" ]; then
          substituteInPlace $unpacked/@vscode/sudo-prompt/index.js \
            --replace-fail "/usr/bin/pkexec" "/run/wrappers/bin/pkexec" \
            --replace-fail "/bin/bash" "${bash}/bin/bash"
        fi
        rm -rf "$packed"
        ln -rs "$unpacked" "$packed"
      elif [ -d "$unpacked" ]; then
        if [ -f "$unpacked/@vscode/sudo-prompt/index.js" ]; then
          substituteInPlace $unpacked/@vscode/sudo-prompt/index.js \
            --replace-fail "/usr/bin/pkexec" "/run/wrappers/bin/pkexec" \
            --replace-fail "/bin/bash" "${bash}/bin/bash"
        fi
      fi
    ''
    # The IDE's agy extension downloads a generic Linux agy into ~/.gemini/bin
    # and spawns it as its backend. Outside the FHS environment that binary has
    # no ELF interpreter (unless nix-ld is enabled), so the spawn fails with
    # ENOENT (issue #145). Make the extension use the Nix-built CLI instead. The
    # anchors are class members, whose names survive minification. The
    # extension gets the binary itself where the package has one apart from
    # bin/agy (passthru.unwrapped): on Linux bin/agy is a launcher script
    # that edits the CLI's saved settings (issue #167).
    + lib.optionalString isIde ''
      ext=resources/app/extensions/agy/vscode/extension.js
      agy=${google-antigravity-cli.unwrapped or (lib.getExe google-antigravity-cli)}
      for anchor in 'this\.binaryAcquirer=[A-Za-z0-9_$]+;' 'getInstalledTargetPath\(\)\{return [A-Za-z0-9_$]+\(\)\}'; do
        n=$(grep -oE "$anchor" "$ext" | wc -l)
        if [ "$n" -ne 1 ]; then
          echo "error: expected one match of '$anchor' in $ext, found $n" >&2
          exit 1
        fi
      done
      sed -E -i \
        -e "s|this\.binaryAcquirer=[A-Za-z0-9_\$]+;|this.binaryAcquirer=async()=>\"$agy\";|" \
        -e "s|getInstalledTargetPath\(\)\{return [A-Za-z0-9_\$]+\(\)\}|getInstalledTargetPath(){return \"$agy\"}|" \
        "$ext"
      n=$(grep -oF "\"$agy\"" "$ext" | wc -l)
      if [ "$n" -ne 2 ]; then
        echo "error: expected 2 references to $agy in $ext after patching, found $n" >&2
        exit 1
      fi
    '';

    unpackPhase = ''
      tar -xzf $src
      for d in *; do
        if [ -d "$d" ]; then
          cd "$d"
          break
        fi
      done
    '';

    desktopItems = [ desktopItem ];

    installPhase = ''
      runHook preInstall

      mkdir -p $out/lib/${pname}
      cp -r ./* $out/lib/${pname}/

      # Provide a dummy tunnel script to avoid ENOENT errors when running 'antigravity tunnel'
      mkdir -p $out/lib/${pname}/resources/bin
      cat <<'EOF' > $out/lib/${pname}/resources/bin/antigravity-tunnel
      #!/usr/bin/env bash
      echo "Remote tunneling is not supported in the Linux package of Google Antigravity because the required proprietary binary is not bundled." >&2
      exit 1
      EOF
      chmod +x $out/lib/${pname}/resources/bin/antigravity-tunnel

      # Create an intermediate launcher script that resolves $HOME at runtime
      cat <<'EOF' > $out/lib/${pname}/launcher.sh
      #!/bin/sh
      bin="$1"
      shift
      ${linkDevToolsPort}
      exec "$bin" ${lib.optionalString isIde ''--user-data-dir="$HOME/.antigravity-ide"''} "$@"
      EOF
      chmod +x $out/lib/${pname}/launcher.sh

      mkdir -p $out/bin
      makeWrapper $out/lib/${pname}/launcher.sh $out/bin/${desktopIcon} \
        --add-flags $out/lib/${pname}/${binaryRelPath} \
        --set CHROME_BIN ${chrome-wrapper}/bin/google-chrome-stable \
        --set CHROME_PATH ${chrome-wrapper}/bin/google-chrome-stable \
        --prefix PATH : "${
          lib.makeBinPath [
            chrome-wrapper
            browserPkg
          ]
        }" \
        --prefix LD_LIBRARY_PATH : "${lib.makeLibraryPath dlopenLibs}" \
        --set-default ALSA_PLUGIN_DIR "${pipewire}/lib/alsa-lib" \
        --prefix XDG_DATA_DIRS : "${gsettings-desktop-schemas}/share/gsettings-schemas/${gsettings-desktop-schemas.name}:${gtk3}/share/gsettings-schemas/${gtk3.name}"

      # Install icon from the app resources
      mkdir -p $out/share/pixmaps $out/share/icons/hicolor/1024x1024/apps
      if [ -f "$out/lib/${pname}/resources/app.asar" ]; then
        asar extract $out/lib/${pname}/resources/app.asar temp_extracted
        cp temp_extracted/icon.png $out/share/pixmaps/${desktopIcon}.png
        cp temp_extracted/icon.png $out/share/icons/hicolor/1024x1024/apps/${desktopIcon}.png
        rm -rf temp_extracted
      elif [ -f "$out/lib/${pname}/resources/app/resources/linux/code.png" ]; then
        cp $out/lib/${pname}/resources/app/resources/linux/code.png $out/share/pixmaps/${desktopIcon}.png
        cp $out/lib/${pname}/resources/app/resources/linux/code.png $out/share/icons/hicolor/1024x1024/apps/${desktopIcon}.png
      fi

      runHook postInstall
    '';
  };

  # ── macOS (Darwin) Package ─────────────────────────────────

  darwin-package = stdenv.mkDerivation {
    inherit pname version meta;
    src = finalSrc;

    nativeBuildInputs = [
      _7zz
      darwin.sigtool
    ];

    sourceRoot = ".";

    dontFixup = true;

    installPhase = ''
      runHook preInstall

      mkdir -p $out/Applications

      shopt -s nullglob
      apps=( ./*.app ./*/*.app )
      if [ ''${#apps[@]} -ne 1 ]; then
        echo "error: expected exactly one .app bundle in DMG, found ''${#apps[@]}: ''${apps[*]}" >&2
        exit 1
      fi
      appDir="''${apps[0]}"
      cp -r "$appDir" $out/Applications/

      destApp="$out/Applications/$(basename "$appDir")"
      for exe in "$destApp"/Contents/MacOS/*; do
        if [ -f "$exe" ] && [ -x "$exe" ]; then
          codesign --force --sign - "$exe"
        fi
      done

      runHook postInstall
    '';
  };
in
assert lib.assertMsg (stdenv.hostPlatform.isDarwin || browserPkg != null) ''
  No browser package available for Antigravity on ${stdenv.hostPlatform.system}.
  Make sure you have allowUnfree = true to use google-chrome, or override
  browserPkg with pkgs.chromium / pkgs.brave.
'';
if stdenv.hostPlatform.isDarwin then
  darwin-package
else if useFHS then
  fhs-package
else
  no-fhs-package
