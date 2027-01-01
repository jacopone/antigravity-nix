{
  lib,
  stdenv,
  fetchurl,
  autoPatchelfHook,
  runtimeShell,
  coreutils,
  jq,
  srcOverride ? null,
}:
let
  pname = "google-antigravity-cli";
  system = stdenv.hostPlatform.system;

  versions = builtins.fromJSON (builtins.readFile ../artifacts/versions.json);
  manifest =
    versions."Antigravity CLI".${system} or (throw "Unsupported system for Antigravity CLI: ${system}");

  # versions.json stores only the CLI url + hash, so derive the version from
  # the URL path (e.g. .../antigravity-cli/1.0.2-6109799369277440/...).
  version =
    let
      match = builtins.match ".*/([0-9]+\\.[0-9]+\\.[0-9]+-[0-9]+)/.*" manifest.url;
    in
    if match != null then builtins.elemAt match 0 else "unknown";
in
stdenv.mkDerivation (finalAttrs: {
  inherit pname version;

  src =
    if srcOverride != null then
      srcOverride
    else
      fetchurl {
        inherit (manifest) url;
        sha512 = builtins.substring 7 128 manifest.hash; # Remove 'sha512-' prefix from our JSON
      };

  nativeBuildInputs = lib.optionals stdenv.hostPlatform.isLinux [
    autoPatchelfHook
  ];

  sourceRoot = ".";

  # Rename to agy to avoid naming conflict and match installer behavior.
  #
  # On Linux bin/agy is a launcher (agy-wrapper.sh) around libexec/agy: agy's
  # terminal sandbox mounts FHS paths only, so without read-only rules for the
  # Nix store its helper cannot even re-execute itself (issue #167). The
  # launcher adds those rules to the user's saved agy settings. On Darwin
  # agy's sandbox is a Seatbelt profile (upstream docs), not a mount
  # namespace, and bin/agy stays the binary.
  installPhase = ''
    runHook preInstall

    ${
      if stdenv.hostPlatform.isLinux then
        ''
          install -Dm755 antigravity $out/libexec/agy
          install -Dm755 ${./agy-wrapper.sh} $out/bin/agy
          substituteInPlace $out/bin/agy \
            --replace-fail @runtimeShell@ ${runtimeShell} \
            --replace-fail @agy@ $out/libexec/agy \
            --replace-fail @jq@ ${lib.getExe jq} \
            --replace-fail @coreutils@ ${coreutils} \
            --replace-fail @storeDir@ ${builtins.storeDir}
        ''
      else
        ''
          mkdir -p $out/bin
          cp antigravity $out/bin/agy
        ''
    }
    runHook postInstall
  '';

  # The agy binary itself, without the launcher. The agy extension of the
  # no-FHS IDE spawns this one as its backend.
  passthru.unwrapped = "${finalAttrs.finalPackage}/${
    if stdenv.hostPlatform.isLinux then "libexec" else "bin"
  }/agy";

  meta = with lib; {
    description = "Google Antigravity CLI - Describe what you need, and Antigravity handles the rest";
    homepage = "https://antigravity.google";
    license = licenses.unfree;
    platforms = [
      "x86_64-linux"
      "aarch64-linux"
      "x86_64-darwin"
      "aarch64-darwin"
    ];
    mainProgram = "agy";
  };
})
