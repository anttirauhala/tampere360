import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { describe, expect, it } from 'vitest';

import type { AppContext } from '../lib/config';
import { ALARMS_ENABLED, monitoredAdapterNames } from '../lib/config';
import { MonitoringStack } from '../lib/monitoring-stack';

/**
 * MonitoringStack — hälytysten luonti.
 *
 * Tausta (29.11.2026): devin 30 hälytystä osoittivat SNS-topiciin, jolla ei
 * ollut yhtään tilaajaa. Ne olivat ~koko CloudWatch-lasku (0,10 $/hälytys/kk)
 * ja AWS-konsoli näytti jokaisessa varoituksen "sends a message to an SNS topic
 * with no endpoints". Siksi hälytykset luodaan vain `alarmsEnabled`-lipulla
 * (oletus: prod) ja vain aktiivisille lähteille.
 */

const APP_CONTEXT: AppContext = {
  envName: 'dev',
  account: '132339120388',
  region: 'eu-north-1',
  wafEnabled: false,
};

/**
 * Syntetisoi MonitoringStack ja palauttaa templaatin. Synteesi kestää ~2,7 s,
 * joten tulokset välimuistitetaan: täydessä sarjassa (71 tiedostoa rinnakkain)
 * viisi synteesiä ylitti vitestin 5 s oletusaikarajan.
 */
const templateCache = new Map<string, Template>();

function synthMonitoring(alarmsEnabled: boolean, lambdaNames: string[] = ['api']): Template {
  const cacheKey = `${alarmsEnabled}:${lambdaNames.join(',')}`;
  const cached = templateCache.get(cacheKey);
  if (cached) return cached;

  const app = new cdk.App();
  const base = new cdk.Stack(app, 'BaseStack', {
    env: { account: APP_CONTEXT.account, region: APP_CONTEXT.region },
  });

  const ingestionQueue = new sqs.Queue(base, 'IngestionQueue');
  const dlq = new sqs.Queue(base, 'IngestionDlq');
  const lambdas = lambdaNames.map((name, index) => ({
    name,
    fn: new lambda.Function(base, `Fn${index}${name}`, {
      runtime: lambda.Runtime.NODEJS_24_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => undefined;'),
    }),
  }));
  const httpApi = new apigwv2.HttpApi(base, 'HttpApi');

  const monitoring = new MonitoringStack(app, 'MonitoringStack', {
    appContext: APP_CONTEXT,
    env: { account: APP_CONTEXT.account, region: APP_CONTEXT.region },
    alarmsEnabled,
    dlqs: [{ name: 'ingestion', queue: dlq }],
    ingestionQueue,
    lambdas,
    httpApi,
  });

  const template = Template.fromStack(monitoring);
  templateCache.set(cacheKey, template);
  return template;
}

describe('ALARMS_ENABLED', () => {
  it('kytkee hälytykset päälle vain prodissa', () => {
    expect(ALARMS_ENABLED.prod).toBe(true);
    expect(ALARMS_ENABLED.dev).toBe(false);
    expect(ALARMS_ENABLED.test).toBe(false);
  });
});

describe('monitoredAdapterNames', () => {
  it('jättää disabloidut lähteet pois (events, rescue)', () => {
    const names = monitoredAdapterNames();
    expect(names).not.toContain('ingest-events');
    expect(names).not.toContain('ingest-rescue');
  });

  it('sisältää aktiiviset lähteet', () => {
    expect(monitoredAdapterNames().sort()).toEqual([
      'ingest-fmi-cap',
      'ingest-nysse',
      'ingest-police',
      'ingest-tampere-traffic',
    ]);
  });
});

describe('MonitoringStack — alarmsEnabled=false', () => {
  it('ei luo yhtään hälytystä (vain dashboard ja topic)', () => {
    const template = synthMonitoring(false);
    template.resourceCountIs('AWS::CloudWatch::Alarm', 0);
    template.resourceCountIs('AWS::CloudWatch::Dashboard', 1);
    template.resourceCountIs('AWS::SNS::Topic', 1);
  }, 20_000);

  it('kertoo tilan outputissa (AlarmsEnabled=false)', () => {
    const template = synthMonitoring(false);
    const outputs = template.findOutputs('*');
    expect(outputs['AlarmsEnabled']?.Value).toBe('false');
  }, 20_000);
});

describe('MonitoringStack — alarmsEnabled=true', () => {
  it('luo DLQ-, ikä-, virhe- ja API-kustannussuojahälytykset', () => {
    const template = synthMonitoring(true);
    // 1 DLQ + 1 ingestion-age + 1 errors + 3 API-kustannussuojaa
    template.resourceCountIs('AWS::CloudWatch::Alarm', 6);
  }, 20_000);

  it('jättää throttles-hälytyksen pois, jos query-Lambdaa ei ole listassa', () => {
    const template = synthMonitoring(true, ['normalize']);
    // 1 DLQ + 1 ingestion-age + 1 errors + 2 API-kustannussuojaa
    template.resourceCountIs('AWS::CloudWatch::Alarm', 5);
  }, 20_000);

  it('nimeää hälytykset ympäristöetuliitteellä ja kytkee SNS-actionin', () => {
    const template = synthMonitoring(true);
    const alarms = template.findResources('AWS::CloudWatch::Alarm');
    const names = Object.values(alarms).map(
      (alarm) => (alarm.Properties as { AlarmName: string }).AlarmName,
    );

    expect(names).toContain('tampere360-dev-dlq-ingestion');
    expect(names).toContain('tampere360-dev-ingestion-age');
    expect(names).toContain('tampere360-dev-errors-api');
    expect(names).toContain('tampere360-dev-api-throttles');

    for (const alarm of Object.values(alarms)) {
      expect((alarm.Properties as { AlarmActions: string[] }).AlarmActions.length).toBe(1);
    }
  }, 20_000);
});
