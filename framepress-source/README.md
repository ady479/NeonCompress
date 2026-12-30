# NeonCompress

Codificador de video SVT-AV1 desarrollado con Nuxt, Vue y Electron. Procesa una cola de videos localmente con FFmpeg y ofrece interfaz en español e inglés.

## Requisitos

- Node.js 24.15 o superior en la rama 24 LTS.
- FFmpeg y FFprobe disponibles en `PATH`, con el codificador `libsvtav1`. Las opciones de audio requieren los codificadores correspondientes en la compilación de FFmpeg.

En Windows se puede instalar FFmpeg con `winget install Gyan.FFmpeg`. Abre una terminal nueva tras la instalación y comprueba el codificador con `ffmpeg -hide_banner -h encoder=libsvtav1`.

## Ejecutar en escritorio

Abre una terminal en esta carpeta y ejecuta ambos comandos.

```powershell
npm.cmd ci
npm.cmd run dev:desktop
```

La primera ejecución puede descargar el binario de Electron. En las siguientes sesiones puedes abrir NeonCompress con el segundo comando.

Añade archivos, carpetas o DVD desde **Origen**. En **Selección** marca los títulos o videos que quieras incluir y elige las pistas y el rango. En **Exportación** revisa el preajuste y el formato, y comienza la compresión. Puedes cambiar la carpeta de salida desde el resumen de cualquiera de los tres pasos.

## DVD-Video e idioma

- **DVD-Video.** Pulsa **Abrir DVD** y elige una carpeta `VIDEO_TS` sin cifrar o la carpeta que la contiene. También puedes elegir la estructura accesible en una unidad montada. Los títulos secuenciales de un solo ángulo se añaden individualmente a la cola. Puedes previsualizarlos y seleccionar rangos por capítulos, audio y subtítulos de salida. Selecciona una carpeta de destino fuera del DVD.
- **Alcance del DVD.** El lector verifica los archivos de la estructura antes de enviarlos a FFmpeg como MPEG-PS. El flujo admite contenido sin restricciones de reproducción en carpetas locales. Las imágenes ISO y los títulos con navegación no secuencial o con varios ángulos quedan fuera de este flujo.
- **Idioma.** En **Preferencias → General → Idioma** puedes elegir español, inglés o el idioma preferido del sistema. Con la opción del sistema, NeonCompress toma el primer idioma compatible y usa inglés cuando la lista no contiene español ni inglés.

## Ajustes avanzados

- **Video SVT-AV1.** CRF, bitrate medio o tamaño objetivo por video, en 8 o 10 bits. El modo de bitrate admite dos pasadas cuando la versión instalada lo permite. El tamaño objetivo es aproximado y depende del control de tasa, la duración y las pistas de audio.
- **Contenedor.** MKV, MP4 o WebM, con control de capítulos y optimización de inicio para MP4.
- **Tamaño y filtros.** Rotación, volteo, recorte, escalado, relación de píxel, relleno, filtros de restauración y conversión de color SDR. La vista previa muestra el resultado del tamaño y los filtros sobre un fotograma del origen.
- **Audio.** Varias reglas por pista, copia directa y códec de respaldo. La compatibilidad de audio depende del contenedor.
- **Preajustes.** Guarda tus ajustes en NeonCompress e intercámbialos como archivos JSON.

El campo de parámetros adicionales de SVT-AV1 acepta pares `clave=valor` separados por dos puntos. La disponibilidad de optimizaciones, dos pasadas y parámetros nativos depende de la compilación instalada. [Documentación de parámetros de SVT-AV1](https://github.com/AOMediaCodec/SVT-AV1/blob/main/Docs/Parameters.md)

## Preferencias y perfiles de selección

- **Preferencias.** Tema claro, oscuro o del sistema, reproductor, aviso de finalización, bandeja, trabajos simultáneos, prioridad, presupuesto de núcleos, decodificación automática, reintentos, archivos parciales y registros. La vigilancia de carpetas detecta nuevos archivos cuando terminan de escribirse. Las reglas de batería, espacio libre y procesos esperan antes de iniciar otro trabajo.
- **Destino.** Elige la carpeta de salida o guarda junto al origen. Al importar una carpeta, puedes conservar sus subcarpetas. La plantilla de nombre admite `{source}`, `{index}`, `{format}` y `{profile}`. Puedes preguntar, renombrar, omitir o reemplazar según el caso. Un video de origen queda protegido al resolver conflictos.
- **Selección.** Filtra por extensión, tamaño, duración y dimensiones. Exporta todo el video, un intervalo de segundos o capítulos. Selecciona y ordena pistas por idioma o número. Los subtítulos externos `.srt`, `.ass` y `.ssa` se buscan junto al video cuando activas esa opción. Puedes incrustar la primera pista de texto y conservar pistas seleccionables según el contenedor. Las pistas forzadas se identifican por sus marcas disponibles.
- **Automatización.** Asigna un preajuste de codificación a un perfil de selección e inicia la cola tras añadir los videos. Al reabrir NeonCompress, los trabajos pendientes se pueden reiniciar desde el comienzo. La opción de papelera pide confirmación después de una exportación exitosa.

## Compilar y abrir

```powershell
npm.cmd run build
npm.cmd start
```

La compilación genera la interfaz en `.output/public`. Electron la abre localmente. El equipo debe tener FFmpeg instalado para comprimir archivos.

## Vista previa en el navegador

```powershell
npm.cmd run dev
```

Abre [127.0.0.1:4317](http://127.0.0.1:4317). La vista web arranca con la cola vacía y el tema oscuro predeterminado. La compresión de archivos y el selector de carpetas del sistema están disponibles en Electron.
