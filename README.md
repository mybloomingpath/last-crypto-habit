# Last Crypto Habit: запуск безкоштовно (Cloudflare Pages + D1)

Файли: index.html (гра), functions/ (сервер), schema.sql (таблиці).
Деталі кроків дивись у відповіді в чаті. Резервна копія тут:

1. GitHub: створи репозиторій, завантаж ВСІ файли зі збереженням папок.
2. Cloudflare: Workers & Pages -> Create -> Pages -> Connect to Git -> твій репозиторій. Build command: порожньо. Output directory: порожньо (або /). Deploy.
3. D1: Storage & Databases -> D1 -> Create database (lch-db) -> Console -> встав вміст schema.sql -> Execute.
4. Pages-проєкт -> Settings -> Bindings -> Add -> D1 database -> Variable name: DB -> lch-db -> Save.
5. Deployments -> Retry deployment (щоб підхопити binding).
6. Відкрий https://НАЗВА.pages.dev та https://НАЗВА.pages.dev/api/state (має показати JSON).
