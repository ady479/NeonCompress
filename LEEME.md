# NeonCompress 1.2.6 · Fuentes para Windows x64

Este paquete es para desarrollo local. La aplicación se instala con el archivo EXE independiente. Las carpetas de QA y el DVD sintético no se incluyen en el instalador.

## Compilación

1. Utiliza Node.js 24.24, las herramientas C++ x64 de Visual Studio 18 y PowerShell 7. Prepara la distribución compartida de FFmpeg 8.1.2 con sus DLL, licencia y README, con ffmpeg.exe y ffprobe.exe disponibles en PATH. Los ensayos se hicieron con SVT-AV1 4.1.0-259-gec17f8382.
2. En `framepress-source`, ejecuta `npm ci`, `native\build.cmd` y `npm run build`. El comando `npm start` abre la versión de desarrollo local. La carpeta conserva el identificador histórico para no romper rutas y perfiles.
3. En `neon-package`, ejecuta `npm ci`. El empaquetador utiliza el ZIP del Electron x64 correspondiente en la caché local de Electron, verifica su huella y requiere las herramientas de NSIS de electron-builder. Ejecuta `node prepare.mjs` y después `node pack.mjs`. La ruta del instalador y su huella quedan en `built.json`. Cada compilación crea una carpeta independiente. El proceso no publica la aplicación y no firma el instalador.
4. De vuelta en la raíz del paquete, ejecuta `./comprobar.ps1` con PowerShell 7 para probar el núcleo y el DVD sintético. Se necesitan varios GB libres para los ficheros temporales. Las entradas de demostración se generan únicamente al probar. Las capturas anteriores de progreso y los perfiles del usuario no forman parte del proyecto.

## Herramienta de instalación

Para la compilación validada en Windows se definió ELECTRON_BUILDER_NSIS_DIR con la ruta absoluta de la subcarpeta windows del paquete nsis-bundle-3.12-wfwns de electron-builder, en nsis@1.2.1. Si existe ese paquete en la caché local, ejecuta en PowerShell antes de node pack.mjs

    $env:ELECTRON_BUILDER_NSIS_DIR=Join-Path $env:LOCALAPPDATA 'electron-builder\Cache\nsis@1.2.1\nsis-bundle-3.12-wfwns\windows'

Con el lanzador makensis.cmd se produjo un error de comillas en esta máquina. Esa ruta carga makensis.exe directamente.

## Pruebas de 1.2.6

La batería de comprobar.ps1 comprende 170 pruebas heredadas de 1.2.5 y seis sobre el arranque del motor AV1. Incluye los casos de conflicto de rutas, conservación de HDR10, cálculo de tiempos y control de cola. Ejecuta las pruebas en Windows x64, en una carpeta de trabajo independiente. Las comprobaciones de enlaces físicos requieren NTFS con permisos suficientes. Se utilizan muestras sintéticas, incluido el pequeño DVD de prueba. Ninguna de las muestras se distribuye con el instalador.

La comprobación inicial de AV1 usa paralelismo reducido. Ante un fallo transitorio o una espera superior a ocho segundos, NeonCompress vuelve a intentarlo una vez con un límite de 15 segundos. El botón «Volver a comprobar» repite la prueba sin iniciar la compresión ni cambiar los ajustes de los trabajos.

La prueba encoder-ui simula dos fallos de arranque, comprueba los avisos en ambos idiomas y recupera la cola. A continuación comprime un MP4 sintético y decodifica el MKV resultante.

## Integración y medidas

Tras compilar, lanza desde la raíz en PowerShell 7, de una en una, las siguientes órdenes. Los arneses de interfaz utilizan Electron de desarrollo para cargar la aplicación empaquetada con datos temporales.

    $env:NEONCOMPRESS_AUDIT_APP=(Get-Content .\neon-package\built.json -Raw | ConvertFrom-Json).archive
    $env:NEONCOMPRESS_AUDIT_ENGINE=$env:NEONCOMPRESS_AUDIT_APP
    node qa126/encoder-ui.cjs pack
    node qa124/queue-ui.cjs pack
    node qa124-dest-ui/homonyms.cjs
    .\qa124\verify-distribution.ps1

El último script compara el contenido del instalador con win-unpacked. Asume el 7za.exe de electron-builder en la caché 7zip@1.0.0 de Windows x64. La alerta de datos al final de la sección 7z corresponde al archivo ejecutable que la contiene.

## Comparación independiente con 1.2.3

Mantén la compilación local de 1.2.3 separada, con sus fuentes y su directorio neon-package completo. Ajusta la primera ruta al directorio de desarrollo de la versión anterior.

    $env:NEONCOMPRESS_BASE_123='C:\laboratorio\base-123'
    $env:NC_QA_BASELINE=Join-Path $env:NEONCOMPRESS_BASE_123 'neon-package\built.json'
    $env:NC_QA_PHASE3=(Resolve-Path .\qa124-hdr\fixtures).Path
    node qa124-hdr/compare.cjs pack
    node qa124-cadence/run.cjs pack 2
    node qa124-eta/eta.cjs packaged
    node qa124-eta/eta-reverse.cjs packaged

El ensayo de HDR exige las huellas de las tres muestras suministradas. El de cadencia genera sus patrones con FFmpeg cuando no encuentra el laboratorio de Fase 3. Comprueba los píxeles y tiempos de cada entrada. La validación adicional contra el JSON histórico de VidCoder solo se ejecuta en presencia de ese informe en la carpeta de entregas del laboratorio original. Los resultados dependen del equipo y su carga. Todos estos arneses son externos a los binarios de la aplicación.

## Aceptación diaria

En una copia recién extraída y compilada, ejecuta desde la raíz y en orden

    node accept-daily/media.cjs
    node accept-daily/daily.cjs
    node accept-daily/integrity.cjs

El primer programa genera cuatro vídeos sintéticos con dos audios, subtítulos y capítulos. El segundo comprime los cuatro mediante la interfaz de la aplicación empaquetada y un perfil aislado. El tercero lee ambas series completas y contrasta sus tiempos, señales y metadatos. Espera cuatro líneas MATCH. Conserva los resultados en esa misma copia. Para repetir desde cero usa otra carpeta limpia. La comprobación de integridad reutiliza los registros JSON ya presentes.

Reserva al menos 25 GiB libres. La cola de prueba tiene un límite propio de 95 minutos y comprueba el espacio cada segundo. Los patrones que equivalen a 24 y 90 minutos usan secuencias repetidas de 12 segundos. Los tiempos dependen de la CPU, de la carga y de la caché. Los identificadores internos del contenedor pueden variar en cada ejecución. El informe de aceptación incluye los resultados medidos y el alcance de las pruebas adicionales de instalación y reproducción.