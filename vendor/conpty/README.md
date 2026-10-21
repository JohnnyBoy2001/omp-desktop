# Bundled ConPTY (x64)

`conpty.dll` and `OpenConsole.exe` from the Microsoft.Windows.Console.ConPTY NuGet package. The host ships them next
to `omp-desktop-host.exe`, so `portable-pty` (which loads `conpty.dll` by bare name) uses this ConPTY instead of the
Windows inbox one. Why, and how the files reach `target\<profile>\` and the installer: see
[docs/architecture.md](../../docs/architecture.md#bundled-conpty).

| | |
|---|---|
| Package | `Microsoft.Windows.Console.ConPTY` **1.24.261001001** (FileVersion 1.24.2610.01001) |
| Source | <https://www.nuget.org/api/v2/package/Microsoft.Windows.Console.ConPTY/1.24.261001001> (SHA-256 of the `.nupkg`: `4D6AADDC1D2385C9F5897DF28F33879F699F8F2783315D5204CF3D8C3616AC5F`) |
| Project | <https://github.com/microsoft/terminal> |
| License | MIT ([LICENSE](LICENSE), copied from microsoft/terminal) |

| File | Path in the package | PE machine | SHA-256 |
|---|---|---|---|
| `conpty.dll` | `runtimes/win-x64/native/conpty.dll` | x64 (`0x8664`) | `5AFEA6C9480E2C7DFD195376DD10996B0AE25CDC6F014E6247FD8AEDC8C34852` |
| `OpenConsole.exe` | `build/native/runtimes/x64/OpenConsole.exe` | x64 (`0x8664`) | `6F8E68DEC4E8E5E15A54ECC8AFA127B0E62139EDC004FFBB4892125FF01D5737` |

Both files carry a valid Microsoft Corporation Authenticode signature. To update them, follow
[docs/development.md#updating-the-bundled-conpty](../../docs/development.md#updating-the-bundled-conpty).
