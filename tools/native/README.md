# Stage 1: the engine builds before the app may claim it

`blud_engine_smoke.cpp` is a program that only compiles if blud.cpp's headers
and archive fit together, and only passes if the API the mobile module will
call behaves: the tool registry, the tool-output parser, the runtime's
start/stop, the permission policy and the provider interface.

`.github/workflows/native-engine.yml` builds it two ways on every run, on
GitHub-hosted ubuntu-24.04:

- with the runner's own compiler, and runs it there, as a live check;
- cross-compiled with the Android NDK for arm64-v8a and x86_64 and linked
  against the cross-built `libblud.a`. Those copies are linked, not run (a
  phone runs them), and a symbol missing from the archive fails the run at link
  time rather than on a device.

`check-engine-build.sh` is the assertion behind both. It checks that every
object inside `libblud.a` is the machine it was built for, that the archive
holds the engine symbols the mobile module calls, and that the linked program
carries them with nothing left unresolved. A step that builds nothing cannot
pass it: an empty archive, a host object in an Android archive, or a stubbed
symbol each fail with the reason printed.

The engine sources are checked out from `vectolith-labs/blud.cpp` at a pinned
commit into `third_party/blud.cpp`.

Nothing under `apps/blud-mobile` is wired to the engine yet.
