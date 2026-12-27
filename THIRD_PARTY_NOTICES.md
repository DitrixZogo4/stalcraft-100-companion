# Third-party notices

## EXBO-Studio / STALZONE Items Database

This project can import and cache item JSON records and PNG icons from the official EXBO-Studio repository:

- Source: https://github.com/EXBO-Studio/stalzone-database
- Documentation: https://eapi.stalzone.com/items.html
- License: Apache License, Version 2.0
- Complete license text: [`third_party/licenses/EXBO-Stalzone-Apache-2.0.txt`](third_party/licenses/EXBO-Stalzone-Apache-2.0.txt)

Imported item data and icons originate from EXBO-Studio / the STALZONE Items Database; they are not authored by the Companion project. Each import run records the pinned upstream commit SHA so the origin of a catalogue revision can be traced. The complete upstream JSON object is retained as structured JSONB provenance, and original icon bytes are stored unchanged under SHA-256 content-addressed keys.

The upstream repository's root was inspected on 2026-12-27: it contains a `LICENSE` file and no separate `NOTICE` file. Any attribution or copyright notices present in individual upstream files must remain with those files when they are redistributed.

The Apache-2.0 license applies to the upstream material covered by that license; this notice does not place the Companion's own source code under Apache-2.0. No permission to use EXBO or STALCRAFT trademarks beyond customary source identification is implied. The Companion is an independent project and is not affiliated with EXBO.
