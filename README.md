# PID Analyzer Web

Локальний web app для аналізу Betaflight `.BBL` логів. Користувач вибирає BBL файл або перетягує його на сторінку; сервер локально запускає `blackbox_decode`, а інтерфейс показує кожну знайдену польотну сесію, step response для roll/pitch/yaw, PID loop input разом із gyro та throttle.

## Запуск

Потрібен Node.js 16 або новіший. З кореня проєкту:

```sh
npm start
```

Відкрий `http://127.0.0.1:4173`. Сервер слухає тільки loopback-інтерфейс; завантажені BBL і тимчасові CSV видаляються після аналізу.

## Decoder

Поклади `blackbox_decode` у `bin/` (на Windows — `bin/blackbox_decode.exe`). Скрипти збірки завантажують офіційний upstream `betaflight/blackbox-tools`, збирають тільки decoder та копіюють його у `bin/`:

- Ubuntu: `./build-decoder-linux.sh` (потрібні `git`, `make`, `gcc`)
- Windows: `powershell -ExecutionPolicy Bypass -File .\build-decoder-windows.ps1` (потрібні Git і Visual Studio Build Tools із MSBuild/C++ workload)

Якщо decoder лежить в іншому місці, задай змінну `BLACKBOX_DECODE` перед запуском. Наприклад, у PowerShell:

```powershell
$env:BLACKBOX_DECODE = 'D:\tools\blackbox_decode.exe'
npm start
```

або в Ubuntu:

```sh
BLACKBOX_DECODE=/opt/blackbox-tools/blackbox_decode npm start
```

## Як рахується відгук

Для кожної осі PID Analyzer відновлює loop input за gyro, P-term і P gain із BBL header. Далі оцінює transfer function через усереднення спектрів сегментів, Wiener regularization і low-pass 25 Hz, після чого інтегрує імпульсну відповідь у step response. На графіку відгук нормалізований до свого піка. Вітер, зовнішні рухи, слабке збудження осі та високий throttle можуть знизити якість оцінки.

## Decoder license

`blackbox-tools` ліцензований за GPLv3. Скрипти збірки отримують вихідний код з [офіційного Betaflight repository](https://github.com/betaflight/blackbox-tools).

## Структура проєкту

- `server.js`, `app.js`, `index.html`, `styles.css` — web app
- `build-decoder-*.sh` / `build-decoder-*.ps1` — збірка decoder’а для Ubuntu та Windows
- `old/` — попередня Python версія, її README та requirements, приклади BBL/BFL і зображення
