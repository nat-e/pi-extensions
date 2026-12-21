# shop-api

- `deploy.sh` deploys the app. It needs `DB_PASSWORD`.
- `sync.sh` syncs analytics events. It needs `API_KEY`.
- Production secrets are encrypted with sops in `secrets.yaml`. Local settings live in `.env`.
