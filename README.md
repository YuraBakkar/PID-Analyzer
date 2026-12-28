# PID Analyzer

Статичний браузерний web app для Betaflight `.BBL` логів. BBL декодується на пристрої користувача через `blackbox_decode`, зібраний у WebAssembly. Файл не надсилається на backend; Node.js сервер для роботи застосунку не потрібен.

## Версія застосунку

Інтерфейс і кеш PWA використовують `APP_VERSION` із `version.js`. Після клонування один раз виконай `git config --local core.hooksPath .githooks`. Хук `pre-commit` автоматично додає 1 до третього числа версії з попереднього коміту й включає файл у коміт. Повторна спроба після скасування коміту дає ту саму версію.

## Збірка decoder’а

Потрібні Git та Emscripten SDK. Скрипт спершу шукає `emcc` у `PATH`, потім перевіряє стандартні шляхи, зокрема `../emsdk/emsdk_env.sh` відносно папки проєкту. Якщо SDK встановлений в іншому місці, активуй його в поточному терміналі й запусти збірку:

```sh
source /шлях/до/emsdk/emsdk_env.sh
./build-decoder-wasm.sh
```

Скрипт завантажить зафіксований revision офіційного [Betaflight blackbox-tools](https://github.com/betaflight/blackbox-tools/tree/113c9c91af89ee801345af5a2828280b81bd123d) у `.build/` і збере `wasm/blackbox-decoder.js` та `wasm/blackbox-decoder.wasm`. Ліцензія decoder’а лежить у `licenses/BLACKBOX-TOOLS-GPL-3.0.txt`.

## Запуск

Опублікуй файли проєкту в корені окремого HTTPS піддомену, наприклад `https://pid.example.com/`. Застосунок використовує абсолютні шляхи від `/`, тому піддомен має віддавати `index.html` з кореня. `.js` має віддаватися як `text/javascript`, `.wasm` як `application/wasm`. Для Apache доданий `.htaccess`; для Netlify/Cloudflare Pages — `_headers`. Для Nginx додай у `server` block:

```nginx
location ~* \.wasm$ {
    default_type application/wasm;
}
location ~* \.webmanifest$ {
    default_type application/manifest+json;
}
location ~* \.(js|mjs)$ {
    default_type text/javascript;
}
```

Node backend не потрібен.

Додано PWA manifest, іконки та service worker: інтерфейс можна встановити з браузера, а shell і decoder кешуються для наступного офлайн запуску. Перший візит потребує мережі; після успішного кешування застосунок може стартувати офлайн. BBL обробляється локально в браузері.

## Перенесені можливості аналізатора

Web app читає `.BBL`, декодує його офіційним `blackbox_decode` у WebAssembly і розбирає кожну польотну сесію з файлу. Можна вибрати або перетягнути кілька BBL за один раз. Розрахунок відбувається локально у браузері.

Для кожної сесії доступні roll, pitch і yaw та два звіти:

- **PID response:** gyro і PID loop input, throttle trace з TPA breakpoint, response по throttle або по часу логу, зважений low/high step response із розподілом вікон, лічильники вікон та оцінка якості.
- **Noise & filters:** gyro, debug і D-term спектри з частотою по горизонталі та throttle по вертикалі, зчитування частоти під курсором, кандидати вузьких піків, gyro noise із filter transmission, throttle trace/distribution, Blackbox header та налаштування фільтрів.
- Керовані межі шкал спектрів і кнопка `Auto`, яка підбирає межі за даними сесії.
- PNG експорт активного звіту одразу для всіх трьох осей.

Response зберігає метод старої версії: 1 s Hann-вікна з 16-кратним перекриттям, 0.5 s response, Wiener deconvolution із cutoff 25 Hz, low/high threshold 500°/s, відсікання слабкого input, ваги якості та гістограму response за throttle. Noise використовує 0.3 s Hann-вікна з 16-кратним перекриттям і відкидає останні приблизно 2 секунди.

Вітер, зовнішні рухи, слабке збудження осі та високий throttle можуть впливати на оцінку step response.

## Структура

- `index.html`, `styles.css`, `app.js` — UI та графіки
- `decoder-worker.js` — browser worker: запуск WebAssembly decoder’а й аналіз даних
- `build-decoder-wasm.sh` — збірка decoder’а для браузера
- `manifest.webmanifest`, `service-worker.js`, `icons/` — встановлення та offline cache PWA
- `licenses/` — ліцензія bundled WebAssembly decoder’а
- `old/` — попередня Python версія та її матеріали

## Аналіз резонансів

Модуль `resonances.js` працює у worker для gyro, debug та D-term. Спектр використовує модуль комплексного FFT для кожної частоти без групування по чотири біни. Через зміну масштабу старі значення амплітуди в a.u. не можна напряму порівнювати з новими. Для підбору кольорової шкали є Auto.

Пошук використовує незгладжений спектр у смугах газу по 5% з мінімум 8 вікнами. У межах 100–1000 Hz до частоти Найквіста шукаємо локальні максимуми з амплітудою від 2× медіани сусідніх частот на відстані 8–30 Hz. Поєднуємо їх за прогнозом частоти з попередніх двох точок із пропуском максимум однієї смуги. Показуємо до п’яти траєкторій із трьома або більше точками.

Ширина оцінюється за перетинами рівня −3 dB у кожній смузі. Q дорівнює відношенню медіанної частоти до медіанної ширини. Для ширини до 5 Hz або двох кроків FFT оцінку приховано. Можливі гармоніки ×2–4 мають збігатися щонайменше у трьох спільних смугах та 80% спільних спостережень. Оцінки евристичні й не підтверджують джерело шуму без телеметрії.
