/**
 * Account and discovery tools (PRD 10.1): who am I, credits, models.
 *
 * This file is also the pattern for every other tool group:
 *  - one `defineTool` per tool, with a zod input object and a handler
 *  - the handler returns `{ text, data }` and throws `FreesoloError` for problems
 *  - text is short and plain, data carries everything including ids
 *  - no handler builds an MCP result, logs, redacts or truncates. `runTool` does that.
 */

import * as z from 'zod/v4';
import { capSettingName, isReadableCap } from '../config.js';
import type { ToolContext } from '../context.js';
import { formatUsd, readCents } from '../format/money.js';
import { oneLine } from '../format/truncate.js';
import { type AnyToolDef, defineTool } from './define.js';
import { asArray, asObject, num, str } from './shared.js';

const noInput = z.strictObject({});

/**
 * Longest piece of one Freesolo string in the text of a result. Names, ids and versions
 * come from Freesolo or from people in the org, so each is cut to one short line before it
 * is printed. The full value stays in the data.
 */
const TEXT_FIELD_CHARS = 80;

/** A Freesolo string as one short line for the text, or undefined when there is none. */
function short(value: unknown, limit = TEXT_FIELD_CHARS): string | undefined {
  const text = str(value);
  return text === undefined ? undefined : oneLine(text, limit) || undefined;
}

const whoami = defineTool({
  name: 'freesolo_whoami',
  title: 'Who am I on Freesolo',
  description:
    'Check that the Freesolo API key works and show the account it belongs to: email, organization, ' +
    'the Flash control plane version, and the settings of this MCP server (mode, spend cap). ' +
    'Call this first when something fails with a key error.',
  class: 'read',
  input: noInput,
  async handler(_args, ctx) {
    const [me, health] = await Promise.all([
      ctx.flash.me(),
      ctx.flash.health().catch(() => undefined),
    ]);
    const orgName = str(me.org_name) ?? str(asObject(me.org).name);
    const orgSlug = str(me.org_slug) ?? str(asObject(me.org).slug);
    const version = str(health?.version);
    // The text gets a short form of each string. The data below keeps the full values.
    const emailText = short(me.email) ?? 'unknown email';
    const orgNameText = short(orgName);
    const orgSlugText = short(orgSlug);
    const versionText = short(version);
    // A cap that was set but could not be read is NaN. It is never shown as money.
    const maxJobCents = ctx.config.maxJobCents;
    const capReadable = isReadableCap(maxJobCents);
    const settings = `This server: ${ctx.config.mode} mode, ${ctx.config.transport} transport`;
    const lines = [
      `Signed in to Freesolo as ${emailText}${orgNameText ? `, organization ${orgNameText}` : ''}${orgSlugText ? ` (${orgSlugText})` : ''}.`,
      versionText
        ? `Flash control plane: version ${versionText}, ${health?.ok === false ? 'reporting a problem' : 'healthy'}.`
        : 'Flash control plane: the health check did not answer.',
      capReadable
        ? `${settings}, spend cap ${formatUsd(maxJobCents)} per training job.`
        : `${settings}, spend cap unreadable. Paid training jobs are refused until ${capSettingName(ctx.config.transport)} is fixed. A free run can still start.`,
    ];
    if (ctx.config.mode === 'read-only')
      lines.push('Read-only mode is on, so tools that change or start things are not offered.');
    for (const warning of ctx.warnings) lines.push(`Configuration warning: ${warning}`);
    return {
      text: lines.join('\n'),
      data: {
        email: str(me.email) ?? null,
        user_id: str(me.user_id) ?? null,
        org_id: str(me.org_id) ?? null,
        org_slug: orgSlug ?? null,
        org_name: orgName ?? null,
        flash: { version: version ?? null, ok: health ? health.ok !== false : null },
        server: {
          mode: ctx.config.mode,
          transport: ctx.config.transport,
          // null together with spend_cap_readable false: the cap was set but could not be read.
          max_job_usd: capReadable ? maxJobCents / 100 : null,
          spend_cap_readable: capReadable,
          uploads_enabled: ctx.uploads !== undefined,
        },
        warnings: [...ctx.warnings],
      },
    };
  },
});

/** Shared with the quote tool: one sentence about how a job would be paid for. */
export function describeFunding(credits: Record<string, unknown>): string[] {
  const balance = readCents(credits.balanceCents);
  const lines = [`Balance: ${formatUsd(balance)}.`];
  if (credits.freeRunAvailable === true) {
    lines.push('Free run: available. The next Agent Training job uses it and costs $0.00.');
  } else if (credits.freeRunAvailable === false) {
    lines.push('Free run: not available.');
  }
  if (typeof credits.hasCard === 'boolean') {
    const topUp =
      credits.autoTopupEnabled === true
        ? `on (${formatUsd(readCents(credits.autoTopupAmountCents))} each time)`
        : credits.autoTopupEnabled === false
          ? 'off'
          : 'unknown';
    lines.push(`Card on file: ${credits.hasCard ? 'yes' : 'no'}. Auto top-up: ${topUp}.`);
    if (credits.hasCard) {
      lines.push(
        'Because a card is on file, Freesolo may charge it for a paid job that the balance does not cover.',
      );
    }
  }
  return lines;
}

const getCredits = defineTool({
  name: 'freesolo_get_credits',
  title: 'Get Freesolo credits',
  description:
    'Show the credit balance in dollars, whether the one free Agent Training run is still available, ' +
    'whether a card is on file, and the fixed price of a training job for each base model. Costs nothing.',
  class: 'read',
  input: noInput,
  async handler(_args, ctx) {
    const credits = await ctx.platform.getCredits();
    const prices = Object.entries(asObject(credits.jobPriceCents))
      .map(([model, cents]) => ({ model, price_cents: readCents(cents) ?? null }))
      .sort(
        (a, b) => (a.price_cents ?? 0) - (b.price_cents ?? 0) || a.model.localeCompare(b.model),
      );
    const lines = describeFunding(credits);
    if (prices.length) {
      lines.push('Training job price by base model:');
      for (const price of prices)
        lines.push(`  ${oneLine(price.model, TEXT_FIELD_CHARS)}: ${formatUsd(price.price_cents)}`);
    }
    lines.push(
      'Get an exact price for one job with freesolo_quote_training_job. That call is free.',
    );
    return {
      text: lines.join('\n'),
      data: {
        balance_cents: readCents(credits.balanceCents) ?? null,
        balance_usd: formatUsd(readCents(credits.balanceCents)),
        free_run_available:
          typeof credits.freeRunAvailable === 'boolean' ? credits.freeRunAvailable : null,
        has_card: typeof credits.hasCard === 'boolean' ? credits.hasCard : null,
        auto_topup_enabled:
          typeof credits.autoTopupEnabled === 'boolean' ? credits.autoTopupEnabled : null,
        auto_topup_amount_cents: readCents(credits.autoTopupAmountCents) ?? null,
        job_prices: prices,
        billing_url: 'https://gym.freesolo.co',
      },
    };
  },
});

const listModels = defineTool({
  name: 'freesolo_list_models',
  title: 'List Freesolo models',
  description:
    'List the base models that can be trained (id, size, supported algorithms, thinking mode) and the ' +
    'researcher models that can run an Agent Training job. Use a base model id as base_model in ' +
    'freesolo_quote_training_job.',
  class: 'read',
  input: noInput,
  async handler(_args, ctx) {
    const [models, researcherRaw] = await Promise.all([
      ctx.flash.listModels(),
      ctx.platform.listResearcherModels(),
    ]);
    const researchers = asArray(asObject(researcherRaw).models ?? researcherRaw);
    const base = models.map((model) => ({
      id: str(model.id) ?? 'unknown',
      display_name: str(model.display_name) ?? null,
      params:
        str(model.params) ?? (num(model.params_b) !== undefined ? `${num(model.params_b)}B` : null),
      algorithms: asArray(model.algos).map(String),
      thinking: str(model.thinking) ?? null,
      recommended_gpu: str(model.recommended_gpu) ?? null,
      notes: str(model.notes) ? oneLine(model.notes, 300) : null,
    }));
    const researcher = researchers.map((model) => ({
      id: str(model.id) ?? 'unknown',
      label: str(model.label) ?? null,
      provider: str(model.provider) ?? null,
      enabled: model.enabled !== false,
      default: model.default === true,
    }));
    const lines = [`Base models (${base.length}):`];
    // Every string in the text is a short form. The data keeps the full ids for the next call.
    for (const model of base) {
      const thinking = short(model.thinking, 40);
      const parts = [
        short(model.params, 40),
        short(model.algorithms.join('/')),
        thinking ? `thinking ${thinking}` : undefined,
      ].filter(Boolean);
      lines.push(
        `  ${oneLine(model.id, TEXT_FIELD_CHARS)}${parts.length ? ` (${parts.join(', ')})` : ''}`,
      );
    }
    lines.push(`Researcher models (${researcher.length}):`);
    for (const model of researcher) {
      const label = short(model.label);
      const flags = [model.default ? 'default' : null, model.enabled ? null : 'disabled']
        .filter(Boolean)
        .join(', ');
      lines.push(
        `  ${oneLine(model.id, TEXT_FIELD_CHARS)}${label ? ` - ${label}` : ''}${flags ? ` (${flags})` : ''}`,
      );
    }
    return { text: lines.join('\n'), data: { base_models: base, researcher_models: researcher } };
  },
});

export function accountTools(_ctx: ToolContext): AnyToolDef[] {
  return [whoami, getCredits, listModels];
}
