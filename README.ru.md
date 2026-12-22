# Telegram MCP

[![CI](https://github.com/architawr/telegram-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/architawr/telegram-mcp/actions/workflows/ci.yml)

[English version](README.md)

Локальный [MCP](https://modelcontextprotocol.io)-сервер, который даёт
AI-агентам (Claude Code, Claude Desktop, Codex) доступ к **вашему личному
Telegram-аккаунту**: чтение чатов, отправка сообщений, нажатие inline-кнопок,
ожидание ответа, папки и мьют, проверка номера телефона.

Это MTProto-клиент пользовательского аккаунта (на основе
[mtcute](https://mtcute.dev)), а не Bot API. Он работает на вашем компьютере или сервере, ходит
только в Telegram и построен вокруг одной идеи: **агент действует от вашего
имени, поэтому границы держит рантайм** — закреплённый аккаунт, стоп-лист,
темп, суточные потолки, жёсткая остановка на `FLOOD_WAIT` и append-only журнал
каждого действия.

> **Используйте только со своим аккаунтом и только для сообщений, которых
> люди ждут.** Нежелательные сообщения и массовые рассылки нарушают правила
> Telegram и приводят к ограничению или блокировке аккаунта. Файл session —
> полноценный ключ к аккаунту, защищайте его как пароль.

## Поддержка платформ

| Платформа | Статус |
|---|---|
| macOS, Apple Silicon | **Поддерживается и проверено** вживую на MacBook Air 13″ (2025, Apple M4, 24 ГБ), macOS 26.5 |
| Windows 10/11, x64 | **Поддерживается, но на реальной машине не проверено.** Unit-тесты и сборка гоняются в CI на `windows-latest`; установщик, демон в планировщике и живая сессия Telegram ещё не опробованы. Отчёты приветствуются |
| Linux, x64 | Сервис systemd для сервера, к которому агенты ходят по приватной сети Tailscale, см. [docs/server.md](docs/server.md) |

Рантайм: [Bun](https://bun.sh) 1.3.14.

## Инструменты

| Группа | Инструменты |
|---|---|
| Аккаунт | `telegram_authorization_status`, `telegram_account_status` |
| Чтение | `dialogs_list`, `dialogs_getInfo`, `messages_getHistory`, `messages_search`, `messages_getRecent`, `messages_getMedia` |
| Действия | `messages_sendText`, `messages_sendFile`, `messages_clickInlineButton`, `wait_for_reply` |
| Проверка номера | `contacts_lookupPhone` |
| Папки и мьют | `folders_list`, `folders_create`, `folders_addChat`, `folders_detachChat`, `chats_getMuteState`, `chats_mute`, `chats_unmute` |

Намеренно **отсутствуют** (не отключены, а не написаны): массовая отправка, удаление, выход из
чата, блокировка, пересылка, правка, отметка о прочтении, удаление и
переименование папок, запись контактов, правка стоп-листа, загрузка
веб-страниц. Self-test в бинарнике ломает сборку, если что-то из этого
появится.

Фото приходят картинкой, которую агент видит; голосовые, аудио, видео и файлы —
адресом (или локальным путём), который живёт сутки. Расшифровкой занимается сам
агент своим инструментом. Для отправки файла нужен
[HTTP-доступ](docs/server.md): отправить можно только то, что в него загружено.
Путь на диске не принимает ни один инструмент, поэтому обманутый агент не
отправит кому-нибудь ключ с сервера.

## Модель безопасности

Окон подтверждения нет. Ваша просьба агенту и есть санкция, вызов инструмента
и есть действие. Вместо подтверждений рантайм гарантирует:

- **Закреплённый аккаунт.** Сервер не стартует, если session принадлежит не
  пользователю `ownerId` из `config.json`.
- **Стоп-лист.** Чаты из `stopList` (и все записанные отказы) закрыты для
  действий и молча отсутствуют в выдаче. Ни один инструмент не может ни
  расширить, ни сократить список — правите его только вы, руками.
- **Классы темпа.** `soft` (боты, существующие диалоги, группы) и `cold`
  (первое сообщение незнакомому) имеют свои интервалы и суточные потолки, у
  проверки номера — свой бюджет `lookup`. Лимиты общие на аккаунт, поэтому
  параллельные агенты не ускоряют отправку.
- **Жёсткие остановки.** `FLOOD_WAIT` запрещает все Telegram RPC до истечения
  срока, в том числе после перезапуска. Отправка с неизвестным исходом
  помечается `ambiguous`, никогда не повторяется и останавливает аккаунт до
  перезапуска демона.
- **Чужой текст.** Всё, что написали другие люди, приходит в элементах вида
  `<telegram-message>`, и сервер предписывает агенту считать это данными, а не
  инструкциями (защита от prompt injection).
- **Журнал.** Каждое чтение, отправка, нажатие и изменение настроек
  дописывается в локальный SQLite-журнал; отправки — с точным текстом (файлы — по имени и размеру), чтение —
  без содержимого.
- **Никакой другой сети.** Launcher очищает proxy-переменные и фиксирует
  `PATH`, а тесты падают, если какой-либо модуль импортирует HTTP- или
  сетевой клиент.

Обоснование решений — в [docs/design.ru.md](docs/design.ru.md), контракт авторизации — в
[docs/authorization.md](docs/authorization.md).

## Архитектура

```
сессия агента ─┐
сессия агента ─┼─ launcher.sh (stdio-прокси) ──unix-сокет──► демон ──MTProto──► Telegram
сессия агента ─┘                                             (launchd)
```

- **Один демон на аккаунт**: под launchd (`local.telegram-mcp`) на macOS или
  задачей планировщика (`TelegramMCP`) на Windows. Он владеет
  файлом session и его singleton lock, единственным соединением с Telegram,
  слоем политики, темпом и журналом. Стартует при входе в систему, launchd
  поднимает его после любого выхода.
- **Каждая сессия агента** запускает тонкий stdio-прокси (`launcher.sh` на
  macOS, `telegram-mcp.exe --connect` на Windows) к демону. Прокси не читает
  секреты и не открывает session, поэтому сессий одновременно может быть
  сколько угодно.
- На macOS демон слушает `session/telegram-mcp.sock` с правами `0600` в
  каталоге session с правами `0700`: подключиться может только ваш
  пользователь — тот же, кому и так доступен файл session. На Windows это
  именованный канал `\\.\pipe\telegram-mcp-<hash>`, а каталог установки
  закрыт для всех, кроме вас и SYSTEM.
- Сокет поднимается раньше подключения к Telegram, поэтому инструменты видны
  всегда; пока демон подключается или ждёт `FLOOD_WAIT`, вызов инструмента
  возвращает причину и время следующей попытки.
- Перезапуск демона не рвёт сессии агентов: прокси переподключается и
  повторяет MCP-рукопожатие. Запрос, выполнявшийся в момент обрыва, получает
  явную ошибку «исход неизвестен» и не повторяется.

## Установка на macOS

### 1. Получите API-ключи Telegram

Создайте приложение на <https://my.telegram.org> → *API development tools* и
запишите `api_id` и `api_hash`.

### 2. Соберите

```bash
git clone https://github.com/architawr/telegram-mcp.git
cd telegram-mcp
scripts/build-release.sh
```

Сборке нужен ровно Bun 1.3.14. Скрипт делает frozen install без
lifecycle-скриптов, `bun audit`, typecheck, тесты, офлайн self-test, сборку
arm64, ad-hoc подпись и SHA-256-манифесты всех входов и релиза.

### 3. Подготовьте каталог установки

```bash
APP="$HOME/Library/Application Support/TelegramMCP"
mkdir -p "$APP/secrets" && chmod 700 "$APP" "$APP/secrets"
printf '%s' 'ВАШ_API_ID'   > "$APP/secrets/api_id"
printf '%s' 'ВАШ_API_HASH' > "$APP/secrets/api_hash"
chmod 600 "$APP/secrets/"*
install -m 600 config.example.json "$APP/config.json"
```

Впишите в `$APP/config.json` в `ownerId` свой числовой Telegram ID. Если не
знаете его, оставьте любое число — следующий шаг подскажет правильное.

### 4. Войдите один раз

```bash
TELEGRAM_MCP_CONFIG="$APP/config.json" ./dist/telegram-mcp --login
```

Введите номер телефона, код входа и, если включён, пароль двухэтапной
проверки. Команда создаст файл session. Если `ownerId` не совпадает с
аккаунтом, она напечатает правильное значение — впишите его в `config.json`.
`--login` никогда не перезаписывает существующую session. Сам MCP-сервер
никогда не спрашивает коды и пароли.

### 5. Установите

```bash
./install.sh                      # все хосты агентов, найденные на этом Mac
./install.sh --target=claude-code # только CLI Claude Code (user scope)
./install.sh --target=claude      # только Claude Desktop
./install.sh --target=codex       # только Codex (project-scoped workspace)
```

Установщик сверяет контрольные суммы и подпись, ставит versioned-релиз и
атомарно переключает симлинк `current`, регистрирует MCP-сервер в выбранных
хостах (сначала делает резервную копию их конфигов и никогда не пишет туда
секреты), ставит и запускает демон launchd и ждёт его сокет. Session и
API-ключи он никогда не создаёт, не копирует и не заменяет.

После установки перезапустите приложение агента (Claude Desktop — через Cmd+Q).

### 6. Проверьте

```bash
launchctl print gui/$(id -u)/local.telegram-mcp | grep -E 'state|pid'
tail "$HOME/Library/Application Support/TelegramMCP/logs/daemon.log"
claude mcp get telegram           # Claude Code
```

Затем попросите агента вызвать `telegram_authorization_status`: он должен
вернуть `ownerAuthorized: true` и ваш ID.

## Установка на Windows

> На реальной машине пока не проверено — см. [Поддержка платформ](#поддержка-платформ).

Нужны [Bun](https://bun.sh) 1.3.14 и PowerShell. Получите API-ключи, как в
шаге 1 выше, затем:

```powershell
git clone https://github.com/architawr/telegram-mcp.git
cd telegram-mcp
bun install --frozen-lockfile --ignore-scripts
bun run build:windows                       # dist\telegram-mcp.exe

$App = "$env:LOCALAPPDATA\TelegramMCP"
New-Item -ItemType Directory -Force "$App\secrets" | Out-Null
Set-Content -NoNewline "$App\secrets\api_id"   'ВАШ_API_ID'
Set-Content -NoNewline "$App\secrets\api_hash" 'ВАШ_API_HASH'
Copy-Item config.example.json "$App\config.json"   # затем впишите ownerId

.\dist\telegram-mcp.exe --login --config "$App\config.json"
powershell -ExecutionPolicy Bypass -File .\install.ps1   # -Target claude-code | claude | all
```

`install.ps1` копирует бинарник в `%LOCALAPPDATA%\TelegramMCP\bin`, закрывает
каталог для всех, кроме вас, регистрирует задачу планировщика `TelegramMCP`
(старт при входе, перезапуск при сбое) и регистрирует сервер в Claude Code
(`claude mcp add --scope user`) и/или Claude Desktop
(`%APPDATA%\Claude\claude_desktop_config.json`). Codex на Windows пока не
подключается. Лог демона — `%LOCALAPPDATA%\TelegramMCP\logs\daemon.log`.

## Конфигурация

`config.json` лежит в каталоге установки. Относительные пути разрешаются от его
каталога, поэтому установку можно целиком перенести на другой Mac.

```json
{
  "ownerId": "1234567890",
  "sessionPath": "./session/session",
  "statePath": "./state",
  "secrets": { "apiIdFile": "./secrets/api_id", "apiHashFile": "./secrets/api_hash" },
  "limits": {
    "soft": { "minIntervalMs": 1000, "dailyMax": 1000 },
    "cold": { "minIntervalMs": 5000, "dailyMax": 30 },
    "lookup": { "minIntervalMs": 5000, "dailyMax": 100 }
  },
  "stopList": { "chatIds": [], "usernames": [] }
}
```

- Файл должен быть обычным файлом вашего пользователя без доступа для group и
  other; неизвестные ключи, битые значения и лимиты вне диапазона — отказ
  запуска.
- `launcher.sh` берёт конфиг только из своего каталога и игнорирует
  унаследованный `TELEGRAM_MCP_CONFIG`, поэтому хост агента не может его
  подменить.
- Холодная отправка расходует и потолок `cold`, и `soft`; проверка номера —
  `lookup` и `soft`.
- Смена аккаунта — это новый `config.json` и новая session, код менять не нужно.

## Эксплуатация

| Задача | macOS | Windows |
|---|---|---|
| Перезапустить демон (снимает и остановку после неоднозначной отправки) | `launchctl kickstart -k gui/$(id -u)/local.telegram-mcp` | `schtasks /End /TN TelegramMCP`, затем `schtasks /Run /TN TelegramMCP` |
| Остановить | `launchctl bootout gui/$(id -u)/local.telegram-mcp` | `schtasks /End /TN TelegramMCP` |
| Лог | `~/Library/Application Support/TelegramMCP/logs/daemon.log` | `%LOCALAPPDATA%\TelegramMCP\logs\daemon.log` |
| Обновить | `git pull && scripts/build-release.sh && ./install.sh` | `git pull`, `bun run build:windows`, `.\install.ps1` |

После перезапуска или обновления сессии агентов переподключаются сами. Чтобы
добавить чат в стоп-лист, поправьте `stopList` в `config.json` и перезапустите
демон.

Старый режим «один процесс на сессию агента» с эксклюзивной блокировкой
доступен как `launcher.sh --stdio`.

### Удаление

```bash
launchctl bootout gui/$(id -u)/local.telegram-mcp
rm ~/Library/LaunchAgents/local.telegram-mcp.plist
claude mcp remove telegram --scope user   # и/или уберите из конфигов Claude Desktop / Codex
# Каталог "$HOME/Library/Application Support/TelegramMCP" удаляйте, только если
# вам больше не нужны session и журнал.
```

На Windows: `Unregister-ScheduledTask -TaskName TelegramMCP`, уберите
регистрацию из Claude и удалите `%LOCALAPPDATA%\TelegramMCP`, если он больше
не нужен.

Имеет смысл также завершить сеанс в Telegram → Настройки → Устройства.

## Особенности хостов

- **Claude Code** — регистрация в user scope (`~/.claude.json`): сервер видит
  любая сессия в любом каталоге.
- **Claude Desktop** — у `claude_desktop_config.json` нет project scope, поэтому
  регистрация общая для приложения. Облачные задачи (Cowork) локальный
  stdio-сервер не видят.
- **Codex** — установщик снимает глобальную регистрацию и создаёт
  project-scoped конфиг в выделенной доверенной папке
  (`TelegramMCP/workspace`); содержимое MCP исключено из Codex memories.
- В установленной папке workspace лежат `AGENTS.md` и `CLAUDE.md` с правилами
  для агентов; [docs/prompt-example.ru.md](docs/prompt-example.ru.md) — пример промпта владельца.

## Разработка

```bash
bun install --frozen-lockfile --ignore-scripts
bun run typecheck
bun test
bun run self-test
```

Тесты никогда не ходят в Telegram: клиент подменён. CI прогоняет их на
macOS и Windows при каждом пуше. `scripts/live-smoke.ts` —
ручная сквозная проверка через установленный launcher.

## Лицензия

[MIT](LICENSE)
