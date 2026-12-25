# Job Finder — инструкции для агента

Ты помогаешь человеку поставить и обслуживать Job Finder — приложение для поиска работы на его компьютере с Windows или macOS: оно собирает вакансии, оценивает их через модель по подписке человека, пишет сообщения для отклика и резюме. Человек может не быть разработчиком: объясняй простыми словами и спрашивай, прежде чем что-то ставить.

## Сначала проверь, что уже есть

Ничего не ставь, пока не проверил. Ставь только недостающее; что уже стоит и годится — не трогай.

1. **Система.** Windows 10 или 11 — годится. macOS — `uname -m`: `arm64` (Apple Silicon, M1 и новее) — годится; `x86_64` (Intel) — работает, но проверялось на Apple Silicon и голос там медленный — скажи об этом. Другая система (Linux) — остановись и скажи прямо; ничего не ставь.
2. **Node.js** — `node --version`:
   - `v24…` или новее — годится;
   - нет Node — поставишь (шаг 1 установки);
   - старше 24 — **не обновляй без согласия**: этот Node может быть нужен другим его программам. Скажи, что приложению нужен Node 24, и спроси, можно ли обновить. Если старый Node ему нужен — предложи менеджер версий (nvm-windows, на Mac — nvm или fnm), чтобы были оба.
3. **Git** — `git --version`. Нужен, чтобы получать обновления (`git pull`). Нет — поставишь. На Mac команда `git` без Command Line Tools сама предложит их поставить — это нормально.
4. **Модель** — по подписке человека (вопрос 1 ниже): `claude --version` и `claude auth status` или `codex --version` и `codex login status`. Уже стоит и вход сделан — не трогай.
5. **Google Chrome** — нужен для «Скачать PDF» у резюме. Где искать:
   - Windows: `%ProgramFiles%\Google\Chrome\Application\chrome.exe`, `%ProgramFiles(x86)%\…` или `%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe`;
   - Mac: `/Applications/Google Chrome.app` или `~/Applications/Google Chrome.app`.
   
   Нет — поставишь Chromium для Playwright (шаг 6).
6. **Голос** — только если человек его захочет (вопрос 3): на Windows — видеокарта (`nvidia-smi`), на Mac — Apple Silicon (пункт 1) и Homebrew (`brew --version`).
7. **Место на диске.** Браузеры для Playwright — сотни мегабайт, модель голоса `large-v3-turbo` — около 1,6 ГБ. Мало места — скажи заранее.

## Перед установкой спроси

1. **Какая у него подписка:** Claude (Pro или Max) или ChatGPT (Plus и выше). С Claude приложение работает как есть. С ChatGPT — сначала перевод на Codex по [`CODEX.md`](CODEX.md): там же, что сказать человеку и что проверить.
2. **Будет ли он собирать вакансии из LinkedIn.** Нужен его аккаунт LinkedIn и браузер Firefox для Playwright. Правила LinkedIn запрещают автоматический сбор, аккаунт могут ограничить — скажи об этом.
3. **Хочет ли голосовой ввод.** Распознавание — whisper.cpp на его компьютере. Скажи, что собираешься поставить:
   - Windows с NVIDIA или Mac с Apple Silicon — модель `large-v3-turbo` (около 1,6 ГБ, лучше всего распознаёт русский с английскими терминами);
   - Windows без NVIDIA или Mac на Intel — модель поменьше (`small` или `medium`): быстрее, но ошибается чаще.
   
   Спроси, ставить ли.
4. **Куда поставить** — например, `Документы\job-finder` на Windows или `~/Documents/job-finder` на Mac.

Перечисли человеку одним сообщением: что уже есть, что поставишь и сколько это займёт места. Ставь после его согласия.

## Чего не делать

- Не спрашивай и не вводи пароли, ключи API, ключ hirify, вход в LinkedIn. Вход в Claude или ChatGPT человек делает сам в браузере (`claude auth login` или `codex login`). Вход в LinkedIn и ключ hirify он вводит сам в приложении: «Настройки → Источники».
- Не задавай `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY`: с ними расход идёт с оплаты по API, а не из подписки.
- Не обновляй и не удаляй то, что стояло до тебя (Node, Git, браузеры, Homebrew), без согласия человека.
- Не трогай папки данных — там база, профиль и вход человека. Удалять или переносить — только по его прямой просьбе:
  - Windows: `%APPDATA%\JobFinder` и `%LOCALAPPDATA%\JobFinder`;
  - Mac: `~/Library/Application Support/JobFinder`.
- Не отправляй изменения в чужие репозитории.

## Установка

Шаги для человека — в [`README.md`](README.md), раздел «Установка». Ты делаешь их за него, пропуская то, что уже есть:

1. **Node.js 24 LTS:**
   - Windows — `winget install OpenJS.NodeJS.LTS`; нет `winget` или не сработал — установщик с nodejs.org;
   - Mac — установщик `.pkg` с nodejs.org или Homebrew (`brew install node@24`, затем добавь его в PATH, как подскажет brew).
   
   После установки — новое окно терминала, `node --version` → `v24…`.
2. **Git:** Windows — `winget install Git.Git` или установщик с git-scm.com; Mac — `xcode-select --install` или `brew install git`.
3. **Модель:**
   - Claude: Claude Code — на Windows установщиком по инструкции code.claude.com/docs/en/setup, на Mac — `curl -fsSL https://claude.ai/install.sh | bash`. Затем человек сам: `claude auth login`.
   - ChatGPT: Codex CLI, затем человек сам: `codex login`. Дальше — [`CODEX.md`](CODEX.md) до конца, потом возвращайся сюда.
4. В папке приложения: `npm install`. Вместе с пакетами ставится `@napi-rs/canvas` — им приложение рисует страницу PDF резюме, чтобы подобрать оформление. Не поставился — `npm run doctor` скажет; приложение работает и без него, только не предложит оформление по файлу резюме.
5. Если нужен LinkedIn: `npx playwright install firefox`.
6. Если нет Google Chrome: `npx playwright install chromium` — для «Скачать PDF» у резюме.
7. Если нужен голос:
   - **Windows** — с [страницы релизов whisper.cpp](https://github.com/ggml-org/whisper.cpp/releases) сборку для Windows x64 (с CUDA — если есть NVIDIA, иначе обычную) распакуй целиком, со всеми библиотеками, куда угодно внутри `%LOCALAPPDATA%\JobFinder\whisper\` — приложение само найдёт `whisper-cli.exe`;
   - **Mac** — `brew install whisper-cpp`: приложение найдёт `whisper-cli` в PATH; на Apple Silicon он сам работает на видеоядре;
   - **модель** `ggml-<название>.bin` — с [huggingface.co/ggerganov/whisper.cpp](https://huggingface.co/ggerganov/whisper.cpp) в папку `whisper` (Windows — `%LOCALAPPDATA%\JobFinder\whisper\models\`, Mac — `~/Library/Application Support/JobFinder/whisper/models/`). Приложение берёт `ggml-large-v3-turbo.bin`, если она есть, иначе самую большую модель в папке. Модель VAD (`silero`) — не модель распознавания.
8. `npm run doctor` — повторяй и исправляй, пока нет пунктов с ✗. Пункты с «!» — необязательное: голос, браузер для PDF, Git, отрисовка PDF; что человек хотел — исправь.
9. `npm run shortcut` — на Windows ярлык «Job Finder» на рабочем столе; на Mac приложение «Job Finder» в «Программах» (`~/Applications`) и копия на рабочем столе.
10. Запусти ярлыком и скажи человеку, что дальше. При первом запуске откроется экран настройки — шесть шагов: резюме файлом → роль → опыт: что делал → опыт: чего не делал → условия (языки и страны) → источники. На шаге «Источники» человек сам входит в LinkedIn кнопкой в окне приложения и, если есть, вводит ключ hirify; фильтры поиска предлагает агент приложения — на сайте LinkedIn ничего настраивать не нужно. Пока настройка не закончена, остальное приложение недоступно; её можно прервать — сделанное сохраняется. После «Закончить настройку» откроются «Входящие» и начнётся первый поиск. Шапку резюме (город, языки), истории и правила сообщений человек задаёт позже — в «Настройках» и с «Агентом».

На Mac при первом сохранении ключа hirify система спросит доступ к Связке ключей — человек разрешает сам («Всегда разрешать»).

## Обновление

Данные лежат вне папки приложения, обновление их не трогает:

1. Выключи приложение — кнопка «Выключить» в верхней строке.
2. Код переехал на GitHub. Если `git remote get-url origin` показывает `gitlab.com` — один раз: `git remote set-url origin https://github.com/ArtemissNovikov/job-finder-app.git`.
3. `git pull`. Если приложение переведено на Codex — `git pull --rebase` в ветке `codex`; конфликты разбери сам.
4. `npm install`, `npm run doctor`.
5. Запусти ярлыком: интерфейс пересоберётся сам.

## Если что-то не работает

- `npm run doctor` — что не так с установкой; там же — путь к папке данных.
- Журнал приложения — `jobfinder.log` в папке данных (Windows — `%APPDATA%\JobFinder`, Mac — `~/Library/Application Support/JobFinder`): последние строки с `error` или `warn`.
- Приложение не открывается: занят порт 47821 — `npm run doctor` скажет. Переменная `JOBFINDER_PORT` меняет порт.
- На Mac приложение «Job Finder» не находит `claude`: лаунчер добавляет в PATH `~/.local/bin`, `/opt/homebrew/bin` и `/usr/local/bin` — если `claude` стоит в другом месте, скажи человеку и пересоздай приложение после установки туда.
- Восстановить базу: выключить приложение, заменить `jobfinder.db` в папке данных файлом из `backups`.
