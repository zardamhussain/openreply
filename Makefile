DC := docker compose -p openreply -f docker-compose.openreply.yml
SERVICES := migrate web worker cron
TAIL ?= 30

.PHONY: deploy build migrate restart restart-web restart-worker restart-cron logs ps

deploy: build migrate restart

build:
	$(DC) build $(SERVICES)

migrate:
	$(DC) run --rm --no-deps migrate

restart: restart-web restart-worker restart-cron

restart-web:
	$(DC) up -d --no-deps --force-recreate web && $(DC) logs --tail=$(TAIL) web

restart-worker:
	$(DC) up -d --no-deps --force-recreate worker && $(DC) logs --tail=$(TAIL) worker

restart-cron:
	$(DC) up -d --no-deps --force-recreate cron && $(DC) logs --tail=$(TAIL) cron

logs:
	$(DC) logs -f --tail=$(TAIL) web worker cron

ps:
	$(DC) ps
