# Font fixtures

Tiny subsets of variable fonts from Google Fonts, used by `tests/fontInstance.test.ts`.
Both are licensed under the SIL Open Font License 1.1 (see the `OFL-*.txt` files next to them).

| File                        | Source                         | Glyphs kept           |
| --------------------------- | ------------------------------ | --------------------- |
| `InterVariable-subset.ttf`  | `Inter[opsz,wght].ttf`         | `HIOabdeghilnorst Ä`  |
| `RobotoVariable-subset.ttf` | `Roboto[wdth,wght].ttf`        | `Hab`                 |

Made with `pyftsubset <font> --text=… --layout-features='*'` (Roboto without the layout flag).
The subsets keep `fvar`, `gvar`, `avar` and `HVAR`, so they are still variable fonts.
