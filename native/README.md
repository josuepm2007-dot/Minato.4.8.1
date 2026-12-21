# MINATO Native Engine (`native/`) — v4.8.0

Motor nativo opcional en **Rust puro (`std`, cero crates externas, `#![forbid(unsafe_code)]`)** diseñado para complementar el backend Node.js/TypeScript de **MINATO AI STUDIO 4.8.0** sin reemplazar Firebase, el Zero-Knowledge Vault ni el GlobalOrchestrator.

## Arquitectura de crates

- `minato-core`: contrato `1.0.0`, concurrencia acotada adaptativa (`resolve_worker_count`), `Sha256` RFC 6234 y parser/serializador JSON sin pérdida.
- `minato-security`: confinamiento de rutas (`confine_path`), redacción de secretos preservando prosa diagnóstica (`zk4a10c2`) y sanitización recursiva para exportaciones.
- `minato-files`: hashing SHA-256 en streaming (buffer fijo de 64 KiB) e inspección concurrente por lotes.
- `minato-diagnostics`: vista estructural con los 14 campos canónicos, preservación de campos futuros/anidados y ordenamiento cronológico de la línea de tiempo.
- `minato-history`: búsqueda profunda, filtrado (`ownerUid`, `outcome`, `status`, `severity`, `source`, `search`) y exportación completa Markdown/JSON sin truncamiento.
- `minato-engine`: binario `minato-native-engine` con protocolo **stdio JSON-lines** (contrato `1.0.0`) y banderas `--version`, `--status`, `--self-test`, `--benchmark`.

## Compilación y pruebas (Linux / Kubuntu)

```bash
cd native
cargo test --workspace
cargo build --release
./target/release/minato-native-engine --self-test
./target/release/minato-native-engine --status
./target/release/minato-native-engine --benchmark
```

## Variables de entorno opcionales

- `MINATO_NATIVE_BIN`: ruta explícita al binario `minato-native-engine`.
- `MINATO_NATIVE_MAX_THREADS`: límite de hilos trabajadores (por defecto `min(max(1, cores / 2), 2)`, conservador para Intel Core i3-1215U / 7.5 GiB RAM).

## Límites de seguridad

- **Nunca** recibe, descifra ni almacena claves del Zero-Knowledge Vault, passphrases, Recovery Codes ni credenciales de Firebase.
- **Sin** bloques `unsafe` (`#![forbid(unsafe_code)]`) y **sin** dependencias externas de crates.io.
- Si el binario no está compilado o falla en tiempo de ejecución, Node.js realiza **fallback automático** al motor TypeScript equivalente sin interrumpir la aplicación.
