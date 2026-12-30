# NeonCompress

Compresor de vídeo de escritorio para Windows x64. Utiliza SVT-AV1 por CPU y permite procesar vídeos en cola, seleccionar pistas de audio y subtítulos y verificar las salidas.

**Versión 1.2.6** · Interfaz en español e inglés.

[Instalador para Windows x64 y huella SHA-256](https://github.com/ady479/NeonCompress/releases/tag/v1.2.6)

Consulta la [guía de compilación y pruebas](LEEME.md) para preparar las dependencias, ejecutar la aplicación y generar el instalador.

## Estructura

- [framepress-source](framepress-source) contiene la interfaz Nuxt/Vue, el proceso principal de Electron, el motor y las pruebas. Conserva su nombre histórico por compatibilidad.
- [neon-package](neon-package) contiene el empaquetador de Windows x64.
- [comprobar.ps1](comprobar.ps1) ejecuta las pruebas automatizadas.
- [accept-daily](accept-daily) contiene los ensayos de aceptación con material sintético.
- [qa126](qa126) comprueba la recuperación tras un fallo al iniciar el motor AV1.

Las pequeñas muestras de DVD y HDR incluidas se utilizan en las pruebas. Los vídeos que genera la prueba de aceptación se crean localmente.
