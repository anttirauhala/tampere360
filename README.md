# Tampere360

Tampereen seudun reaaliaikainen tilannekuva: liikennehäiriöt, poliisitiedotteet,
pelastustoimi, säävaroitukset, yleisötapahtumat ja joukkoliikenne — kaikki
yhdessä palvelussa.

**Täysin serverless, tapahtumavetoinen AWS-arkkitehtuuri. Infra as Code (AWS CDK v2).**

## Arkkitehtuuri pähkinänkuoressa

```
Ulkoiset lähteet (Tampere Traffic API, Poliisi RSS, FMI CAP,
Visit Tampere/Eventz, Nysse GTFS-RT, pelastustoimi)
  → EventBridge Scheduler
  → lähdekohtaiset Lambda-adapterit (raakadata S3:een)
  → SQS ingestion queue
  → normalisointi-Lambda (yhteinen Tampere360Event-malli)
  → EventBridge custom bus
  → prosessointi (validointi, aluesuodatus, deduplikointi, vanhentuminen)
  → DynamoDB
  → API Gateway HTTP API
  → React SPA (S3 + CloudFront)
```

Tarkka suunnitelma: [`.clinerules/implementation_plan.md`](./.clinerules/implementation_plan.md)

## Repositoriorakenne

```
apps/                       # Sovellukset (Lambda-handlerit, React)
  web/                      # React SPA (Vite + TanStack Query + MapLibre) — vaihe 4
  api/                      # Query-Lambda — vaihe 2
  ingest-*/                 # Lähdeadapterit — vaiheet 2–3
  normalize/                # Normalisointi-Lambda — vaihe 2
  situation-processor/      # Validointi, aluesuodatus, deduplikointi — vaihe 2
packages/
  event-contracts/          # Yhteinen tapahtumamalli ja sopimustyypit
  source-adapter-sdk/       # EventSourceAdapter-rajapinta + apurit
  observability/            # Jäsennelty logitus, correlation ID, mittarit
infra/                      # AWS CDK -stackit — vaihe 1
.github/                    # GitHub Actions: ci.yml + deploy-dev/prod.yml + setup
scripts/                    # smoke.mjs (deployn jälkeinen savutesti)
docs/architecture/          # Arkkitehtuuridokumentaatio
docs/adr/                   # Arkkitehtuuripäätökset (ADR)
```

## Vaatimukset

- **Node.js 24.22.1** (AWS Lambda -runtime `nodejs24.x`; hallitaan nvm:llä)
- npm 11+
- AWS CLI + kredentiaalit (region `eu-west-1`)
- AWS CDK v2 (`npm install -g aws-cdk`)

Node 24:n asennus: ks. `.clinerules/implementation_plan.md` §2.

## Kehitys

```bash
npm install          # asentaa riippuvuudet kaikille workspace-paketeille
npm run build        # kääntää paketit (contracts → sdk → observability → infra) + web-buildin
npm run build:web    # pelkkä React-frontendin build (apps/web/dist)
npm run dev:web      # Vite-dev-palvelin (http://localhost:5173)
npm test             # ajaa vitest-testit
npm run test:watch   # testit watch-tilassa
npm run lint         # ESLint
npm run format       # Prettier
```

### Frontend paikallisesti

Vite-dev-palvelin tarvitsee API-osoitteen. Tuotannossa se luetaan
`/config.json`-tiedostosta (CDK kirjoittaa sen bucketiin), paikallisesti
ympäristömuuttujasta:

```bash
cd apps/web
VITE_API_URL=https://<api-id>.execute-api.eu-north-1.amazonaws.com npm run dev
```

Ilman muuttujaa kyselyt menevät samaan origin-palvelimeen (`/v1/...`), jolloin
Viten proxyä ei ole käytössä — käytä siis `VITE_API_URL`:ia.

## CI/CD (GitHub Actions)

Putki on määritelty `.github/`-hakemistossa. Tarkka runbook (myös kerran
tehtävät GitHub- ja AWS-asetukset): [`docs/architecture/ci-cd.md`](./docs/architecture/ci-cd.md).

| Työnkulku         | Käynnistyy                                                          | Mitä tekee                                                                                             |
| ----------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `ci.yml`          | PR + push `main`                                                    | build → ESLint → Prettier → testit → `cdk synth` (dev + prod) → `npm audit` — **ei AWS-kirjautumista** |
| `deploy-dev.yml`  | CI vihreä `main`issa (tai manuaalisesti)                            | OIDC → `cdk diff` → `cdk deploy --all` (dev) → savutesti                                               |
| `deploy-prod.yml` | **vain manuaalisesti**, GitHub Environment `prod` vaatii hyväksyjän | OIDC → `cdk diff` → `cdk deploy --all` (prod, `wafEnabled=false`) → savutesti                          |

AWS-kirjautuminen tapahtuu **OIDC-roolilla** — repossa ei ole AWS-avaimia eikä
GitHub-salaisuuksia. Tarvittavat repo-muuttujat ovat `DEV_DEPLOY_ROLE_ARN` ja
`PROD_DEPLOY_ROLE_ARN` (+ valinnainen `AWS_REGION`, oletus `eu-north-1`).

Savutesti ajetaan deployn jälkeen myös käsin:

```bash
node scripts/smoke.mjs --outputs infra/cdk-outputs-dev.json --env dev
node scripts/smoke.mjs --api https://api.tampere247.online \
                       --frontend https://tampere247.online
```

Sama komentoputki paikallisesti: `npm ci && npm run build && npm run lint &&
npm run format:check && npx vitest run && (cd infra && npx cdk synth -c env=dev)`.

## Infra (AWS CDK)

`infra/` sisältää koko AWS-arkkitehtuurin kahdeksana stackina
(foundation, data, eventing, ingestion, event-processing, api, frontend,
monitoring). Komennot (Node 24 + CDK CLI vaaditaan):

```bash
npm run synth        # syntesoi kaikki stackit (cdk synth)
npm run diff         # näyttää muutokset AWS:ään nähden
npm run deploy       # deployaa kaikki stackit (cdk deploy --all)
cd infra && npx cdk bootstrap   # kerran per tili/region ennen deployta
```

Ympäristö valitaan kontekstilla: `npx cdk deploy --all -c env=test`.
Prodilla on omat npm-skriptit: `npm run synth:prod`, `npm run diff:prod`,
`npm run deploy:prod` (ks. [`docs/architecture/prod-deploy.md`](./docs/architecture/prod-deploy.md)).

## Julkaistu ympäristö (dev, eu-north-1)

Dev-ympäristön osoitteita **ei kirjata dokumentaatioon**: `cdk deploy` voi
korvata resurssin (esim. CloudFront-jakelun tai HTTP API:n), jolloin sekä
API-id että jakelun domain vaihtuvat. Hae ajantasaiset osoitteet aina
CloudFormationin outputeista:

```bash
# Frontend (CloudFront) ja API (HTTP API) — dev
aws cloudformation describe-stacks --stack-name tampere360-dev-frontend \
  --query 'Stacks[0].Outputs[?OutputKey==`FrontendUrl`].OutputValue' --output text
aws cloudformation describe-stacks --stack-name tampere360-dev-api \
  --query 'Stacks[0].Outputs[?OutputKey==`ApiUrl`].OutputValue' --output text
```

Sama tieto tallentuu deployn yhteydessä tiedostoon, kun `--outputs-file`
annetaan — savutesti lukee sen sieltä:

```bash
cd infra && npx cdk deploy --all -c env=dev --outputs-file cdk-outputs-dev.json
node scripts/smoke.mjs --outputs infra/cdk-outputs-dev.json --env dev
```

CI tekee tämän automaattisesti: _Deploy dev_ kirjoittaa outputit tiedostoon ja
ajaa savutestin niitä vasten (ks. [`.github/workflows/deploy-dev.yml`](./.github/workflows/deploy-dev.yml)).

> **Dev on purettu 29.11.2026.** 8 stackia, 30 hälytystä ja dev-data on
> poistettu kustannussyistä: hälytykset olivat käytännössä koko
> CloudWatch-lasku (4,79 $/kk) eikä topiciin `tampere360-dev-alarms` ollut
> yhtään tilaajaa. Purku, jäljelle jäävät resurssit ja palautus:
> [`docs/architecture/dev-teardown.md`](./docs/architecture/dev-teardown.md).
> Huom: _Deploy dev_ -workflow käynnistyy yhä `main`-haaran CI:n jälkeen, joten
> seuraava merge luo devin automaattisesti uudelleen.

## Tuotanto (prod, eu-north-1)

Prod ajetaan samassa AWS-tilissä omalla nimiavaruudella
(`tampere360-prod-*`) ja omalla domainilla:

| Resurssi                     | Osoite                                |
| ---------------------------- | ------------------------------------- |
| Frontend (CloudFront)        | https://tampere247.online (myös www.) |
| API (HTTP API custom domain) | https://api.tampere247.online         |

Prod-deploy lyhyesti (tarkka runbook: [`docs/architecture/prod-deploy.md`](./docs/architecture/prod-deploy.md)):

```bash
npm ci && npm run build     # web-buildi tarvitaan FrontendStackiin
npm run diff:prod           # esitarkistus
npm run deploy:prod         # cdk deploy --all -c env=prod -c wafEnabled=false --region eu-north-1
```

Prod eroaa dev:stä: oma domain + TLS 1.2, rajattu CORS sekä
`RETAIN`-poistopolitiikat ja DynamoDB-PITR (data ei häviä vahinkopoistossa).
WAF on valmiina mutta **ei käytössä oletuksena** (opt-in
`-c wafEnabled=true` + `cdk bootstrap` us-east-1:een).
Domain-, sertifikaatti- ja hosted zone -tiedot ovat versioituna
`infra/lib/config.ts`-tiedostossa (`ENVIRONMENT_DOMAINS.prod`).

API:n kustannussuojat: throttlaus **10 req/s** (purske 20), query-Lambdan
varattu concurrency **5**, `limit`-oletus **20** ja hälytykset
pyyntöpiikistä/429:stä/Lambda-throttlauksista — ks.
[`docs/architecture/prod-deploy.md` §8](./docs/architecture/prod-deploy.md).
Hälytyksiä on **26 ja ne luodaan vain prodissa** (`ALARMS_ENABLED`); dev/test
saavat vain dashboardin, koska niiden topicissa ei ole tilaajaa. Muista tilata
hälytys-sähköposti SNS-topiciin `tampere360-prod-alarms`.

**Kustannuspiikki?** Hätäohje API:n tiukkaan rajoittamiseen (throttle 1 req/s,
Lambda kiinni, putki ja frontend seis, palautus): [`docs/emergency.md`](./docs/emergency.md).

```bash
curl https://tampere247.online/config.json
curl "https://api.tampere247.online/v1/situations?limit=5"
curl https://api.tampere247.online/v1/health/sources
```

## Lisenssit ja attribuutio

Datalähteet ovat avoimia (CC BY 4.0 tai vastaava). Jokaisen tapahtuman
`attribution`-kenttä kertoo lähteen, ja käyttöliittymä näyttää pakolliset
attribuoinnit (esim. `© OpenStreetMap contributors` karttatiileille,
Ilmatieteen laitos säävaroituksille ja -havainnoille, Fintraffic / Digitraffic
liikennetiedotteille, kelikameroille ja liikennemittauksille, Nysse / Waltti
joukkoliikenteelle sekä saunahaku.fi saunatiedoille).

**Kamerahavainnot** eivät tule avoimesta datasta vaan omasta erillisestä
analyysipalvelusta [`anttirauhala/traffic-cam-analyzer`](https://github.com/anttirauhala/traffic-cam-analyzer)
(YOLO World XL / Replicate, MIT), joka analysoi Digitrafficin kamerakuvia.
Havainto on **automaattinen konepäätelmä, ei vahvistettu tieto**, ja siksi
käyttöliittymä näyttää aina mallin confidencen:
[`docs/architecture/camera-detections.md`](./docs/architecture/camera-detections.md).
