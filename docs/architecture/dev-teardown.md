# Dev-ympäristön purku ja palautus

Dev-ympäristö (`tampere360-dev-*`, 8 stackia) purettiin **29.11.2026**.
Syy oli kustannus ja konsolin varoitukset:

- devin **30 CloudWatch-hälytystä** olivat käytännössä koko CloudWatch-lasku
  (`EUN1-CW:AlarmMonitorUsage` **4,79 $/kk** 11/2026; muut CloudWatch-erät 0 $),
- ne näyttivät AWS-konsolissa varoitusta _"This action sends a message to an SNS
  topic with no endpoints…"_, koska topiciin `tampere360-dev-alarms` ei ollut
  yhtään tilaajaa — kukaan ei siis saanut hälytyksiä.

> **Tämä ei muuta prodia.** Prod (`tampere360-prod-*`, `tampere247.online`) on
> erillinen kokonaisuus omalla KMS-avaimella, domainilla, CORS-rajauksella ja
> hälytystopicilla (jossa on vahvistettu sähköpostitilaus).

## Mitä purku poistaa

| Kohde                                                                                                              | Huom                                                                               |
| ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| 8 CloudFormation-stackia                                                                                           | foundation, data, eventing, event-processing, ingestion, api, frontend, monitoring |
| **30 CloudWatch-hälytystä** + dashboard + SNS-topic                                                                | Hälytykset olivat tilassa `OK`, mutta kukaan ei saanut niitä                       |
| 17 Lambda-funktiota + 3 CDK-custom-resourcea                                                                       |                                                                                    |
| DynamoDB: `situations`, `source-events`, `ingestion-state`                                                         | Dev-data (223 / 549 / 4 riviä) **ei palauteta**                                    |
| S3: `tampere360-dev-raw-*`, `tampere360-dev-web-*`                                                                 | `autoDeleteObjects` tyhjentää bucketit                                             |
| CloudFront-jakelu                                                                                                  | Dev-URL lakkaa toimimasta                                                          |
| API Gateway HTTP API, SQS-jonot + 9 DLQ:ta, 6 Scheduleria, EventBridge bus + arkisto, 18 SSM-parametria, KMS-avain |                                                                                    |

## Mitä jää jäljelle (tarkoituksella)

| Kohde                                                  | Miksi                                                                                                                                                                       |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/tampere360/dev/sources/nysse/api-key` (SecureString) | Luotu **käsin**, ei kuulu stackiin. Tarvitaan, jotta devin palautus ei vaadi salaisuuden uudelleenluontia (muistisääntö: jokainen API-avain viedään erikseen per ympäristö) |
| CDK bootstrap (`CDKToolkit`, assets-bucket)            | Jaettu prodin kanssa                                                                                                                                                        |
| 20 Lambda-logiryhmää                                   | **Poistetaan käsin** — ks. seuraava luku                                                                                                                                    |
| Muiden projektien resurssit samassa tilissä            | `water-temperature-*`, `onenpyora-wheel-api`, `traffic-cam-*` — eivät kuulu tähän repoon                                                                                    |

## Purku

```bash
cd infra
npx cdk destroy --all -c env=dev --region eu-north-1 --force
```

Kesto **10–20 min**, koska CloudFront pitää ensin disabloida ja poistaa.
Jos istunto voi katketa, aja taustalla ja seuraa lokia:

```bash
setsid nohup npx cdk destroy --all -c env=dev --region eu-north-1 --force \
  > /tmp/dev-destroy.log 2>&1 &
```

## Pakollinen siivous purun jälkeen: Lambda-logiryhmät

CDK:n hallitsemat `/aws/lambda/tampere360-dev-*`-logiryhmät ovat `RETAIN`,
joten `cdk destroy` **ei poista niitä** (sama juurisyy kuin
implementation_plan §39, §43 ja §44). Ilman siivousta seuraava deploy kaatuu
virheeseen `AWS::Logs::LogGroup … already exists`.

```bash
aws logs describe-log-groups --region eu-north-1 \
  --log-group-name-prefix /aws/lambda/tampere360-dev- \
  --query 'logGroups[].logGroupName' --output text | tr '\t' '\n' |
  while read -r g; do [ -n "$g" ] && aws logs delete-log-group --log-group-name "$g"; done
```

## Palautus

```bash
npm ci && npm run build          # web-buildi tarvitaan FrontendStackiin
cd infra && npx cdk deploy --all -c env=dev --region eu-north-1 \
  --outputs-file cdk-outputs-dev.json
node ../scripts/smoke.mjs --outputs cdk-outputs-dev.json --env dev
```

Kesto ~13 min. Ensimmäinen data ilmestyy 1–5 minuutissa (Schedulerit), ja
`GET /v1/health/sources` kertoo lähteiden tilan. Frontendin ja API:n osoitteet
**vaihtuvat** — hae ne aina outputeista (ks. README).

> **Huom:** `.github/workflows/deploy-dev.yml` käynnistyy `workflow_run`illa
> jokaisen `main`-haaran CI-ajon jälkeen. Niin kauan kuin se on voimassa,
> **seuraava merge main-haaraan luo devin automaattisesti uudelleen**
> (8 stackia). Hälytyksiä uusi dev **ei** enää saa: `ALARMS_ENABLED` on
> dev/testissä `false` (ks. alla). Tämä on 29.11.2026 **tietoinen päätös**:
> workflowta ei muutettu.

## Verifiointi

```bash
# 1) ei aktiivisia dev-stackeja
aws cloudformation list-stacks --region eu-north-1 \
  --query 'StackSummaries[?starts_with(StackName,`tampere360-dev`) && StackStatus!=`DELETE_COMPLETE`].[StackName,StackStatus]' --output text

# 2) hälytykset: 62 -> 26 (kaikki prod; dev ei luo hälytyksiä)
aws cloudwatch describe-alarms --region eu-north-1 --query 'length(MetricAlarms)' --output text

# 3) prod ennallaan
curl -sI https://tampere247.online/ | head -1
```

## Kustannusvaikutus

| Erä                         |                 Ennen |               Jälkeen |
| --------------------------- | --------------------: | --------------------: |
| Hälytyksiä (koko tili)      | 62 (52 laskutettavaa) | 26 (16 laskutettavaa) |
| `EUN1-CW:AlarmMonitorUsage` |   4,79 $/kk (11/2026) |             ~1,6 $/kk |

Hälytyshinta: 0,10 $/hälytys/kk, ensimmäiset 10 ilmaiseksi. Muut CloudWatch-erät
(logit, dashboardit, metriikat) olivat 0 $, joten hälytykset olivat koko
CloudWatch-lasku.

## Hälytykset devissä ja disabloiduille lähteille (29.11.2026)

Purun lisäksi hälytysten luontia rajattiin koodissa, jotta samat ongelmat eivät
palaa devin uudelleenluonnissa:

| Sääntö                                   | Toteutus                                                                                                                                               |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Hälytykset vain siellä, missä on tilaaja | `ALARMS_ENABLED` (`infra/lib/config.ts`): `prod: true`, `dev/test: false`. Dashboard ja SNS-topic luodaan aina. Ohitus: `-c alarmsEnabled=true`        |
| Ei hälytyksiä disabloiduille lähteille   | `monitoredAdapterNames()` + suodatus `bin/app.ts`:ssä → `events` ja `rescue` eivät saa DLQ- eikä virhehälytystä (Scheduler `DISABLED`, 0 invokaatiota) |
| Regressiosuoja                           | `infra/test/monitoring.test.ts` (8 testiä): 0 hälytystä kuin `alarmsEnabled=false`, 6 kuin `true`, nimet ja SNS-actionit, `monitoredAdapterNames`      |

Tulos: **62 → 26 hälytystä** (prod 30 → 26, dev 30 → 0). Konsolin varoitus
_"…SNS topic with no endpoints"_ poistui kokonaan.

## Toteutuksen kulku (29.11.2026)

| Vaihe                                                 | Tulos                                                            |
| ----------------------------------------------------- | ---------------------------------------------------------------- |
| `cdk destroy --all -c env=dev`                        | ✅ 8 stackia poistettu (CloudFront ~7 min)                       |
| Lambda-logiryhmien siivous                            | ✅ 20 ryhmää poistettu, 0 jäljellä                               |
| `/tampere360/dev/sources/nysse/api-key`               | ✅ tallella (SecureString v4)                                    |
| `cdk deploy tampere360-prod-monitoring --exclusively` | ✅ 16 s — 4 hälytystä poistettu, `AlarmsEnabled=true` output     |
| `cdk deploy tampere360-prod-ingestion --exclusively`  | ✅ 11 s — 4 käyttämätöntä exporttia poistettu                    |
| Testit / lint / format                                | ✅ **752 testiä**, ESLint, Prettier                              |
| Prod-terveys                                          | ✅ frontend 200, `/v1/health/sources` 4 × `OK`, tilanteita tulee |

> **Sudenkuoppa, joka tuli vastaan:** `cdk deploy tampere360-prod-monitoring`
> deployasi myös riippuvuusketjun (data → event-processing → ingestion) ja
> ingestion yritti poistaa exportit _ennen_ monitoringia →
> `Cannot delete export … as it is in use` + automaattinen rollback. Korjaus:
> `--exclusively`, viittaus pois ensin (monitoring), exportti vasta sitten
> (ingestion). Ks. `prod-deploy.md` §7 kohta 10.

## Jäljelle jäävät varoitukset

Ei yhtään tämän repon hälytyksissä. Työn aikana tilistä poistuivat myös
`water-temperature-*-request-spike`-hälytykset ja niiden topicit (erillinen
projekti, ei tämän repon hallinnassa), joten niiden varoitusta ei enää näy.
Tilissä on yhä yksi tilaajaton topic, johon ei liity hälytyksiä:
`traffic-cam-dev-wf-detection-alerts`.
