import { atom, read } from 'claude-code'
import type { On } from 'claude-code'

import type { EffortLevel } from '../../types'
import { EFFORT_LEVELS } from '../effort/levels'
import { COLORS, textStyle } from '../shared/style'
import type { Segment } from '../shared/style'
import { activityParts, lastAnswer, NARROW_BAND_COLUMNS, requestSegments, SEPARATOR, statusParts } from './band-format'
import { choose, EFFORT_KEY_ACTION, togglePicker } from '../effort/effort-picker'
import { isAppSurface } from '../shared/pane'
import { burnoutMinutes, requestTime } from './forecast'
import { syncSidebar } from '../sidebar/sidebar'
import type { Layout } from '../sidebar/sidebar'
import { relayBandLine } from '../relay/relay-status'
import { copySessionName, sessionLabel } from './peer'

const turns = atom({ plugin: 'hubblerc', key: 'turns' } as const, [])
const running = atom({ plugin: 'hubblerc', key: 'running' } as const, [])
const agents = atom({ plugin: 'hubblerc', key: 'agents' } as const, [])
const usage = atom({ plugin: 'hubblerc', key: 'usage' } as const, null)
const git = atom({ plugin: 'hubblerc', key: 'git' } as const, null)
const project = atom({ plugin: 'hubblerc', key: 'project' } as const, '')
const model = atom({ plugin: 'hubblerc', key: 'model' } as const, '')
const effortOverride = atom({ plugin: 'hubblerc', key: 'effortOverride' } as const, null)
const engineEffort = atom({ plugin: 'hubblerc', key: 'engineEffort' } as const, null)
const ultracode = atom({ plugin: 'hubblerc', key: 'ultracode' } as const, false)
const tick = atom({ plugin: 'hubblerc', key: 'tick' } as const, 0)
const effortPicker = atom({ plugin: 'hubblerc', key: 'effortPicker' } as const, null)
const effortAuto = atom({ plugin: 'hubblerc', key: 'effortAuto' } as const, null)
const autoPick = atom({ plugin: 'hubblerc', key: 'autoPick' } as const, null)
const fiveHourLog = atom({ plugin: 'hubblerc', key: 'fiveHourLog' } as const, [])
const lastRequestAt = atom({ plugin: 'hubblerc', key: 'lastRequestAt' } as const, null)
const lastRequest = atom({ plugin: 'hubblerc', key: 'lastRequest' } as const, null)
const sessionId = atom({ plugin: 'hubblerc', key: 'sessionId' } as const, '')
const sessionName = atom({ plugin: 'hubblerc', key: 'sessionName' } as const, null)
const peerName = atom({ plugin: 'hubblerc', key: 'peerName' } as const, null)
const relayStatus = atom({ plugin: 'hubblerc', key: 'relayStatus' } as const, null)

const LEVEL_LABELS: Record<EffortLevel, string> = { low: 'low', medium: 'med', high: 'high', xhigh: 'xhigh', max: 'max' }

/**
 * The three lines above the prompt, in place of the claude-hud status line:
 * 1. model · effort │ context │ 5h and 7d limits with their resets (a burn-out chip when 5h runs out soon) │ project branch │ the session's name (a press copies it)
 * 2. what runs now, or that it waits
 *    (relay's light delegations and runs not finished, counted on a line of their own, only while there are any)
 * 3. the last answer's summary and, while idle, how long since the last request; or the effort slider while it is open
 *
 * Colors only where something needs attention, by the terminal's own color names.
 */
export function showBand(on: On, layout: Layout, autoByDefault: boolean): void {
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const isSidebarUp = await syncSidebar($, layout, e.viewport).catch(() => false)
    if (e.props.hasSurvey) return next(e)
    // Collapsed (ctrl+x ctrl+a), nothing of the tree is on screen: an empty one, and no state read, so
    // the timer's writes redraw nothing. Uncollapsing changes the prop and draws it whole again.
    if (e.props.isCollapsed) {
      const { Box } = $.ui.resolve(e)
      return <Box />
    }

    const [turnList, runningList, agentList, figures, gitInfo, projectName, modelId, override, engine, pickerOpenedAt, auto, pick, log, lastRequestTime, lastSample] =
      await Promise.all([
        read($, turns),
        read($, running),
        read($, agents),
        read($, usage),
        read($, git),
        read($, project),
        read($, model),
        read($, effortOverride),
        read($, engineEffort),
        read($, effortPicker),
        read($, effortAuto),
        read($, autoPick),
        read($, fiveHourLog),
        read($, lastRequestAt),
        read($, lastRequest),
      ])
    const isUltracode = await read($, ultracode)
    // What the sidebar shows besides (CLAUDE.md: the band carries the same): the session's name, relay.
    const id = await read($, sessionId)
    const peer = await read($, peerName)
    const session = id === '' ? undefined : sessionLabel(id, await read($, sessionName), peer)
    // Narrow (a phone): no relay line and no summary of the last answer, which closes the answer itself.
    const isNarrow = e.props.bodyColumns < NARROW_BAND_COLUMNS
    const relay = isNarrow ? [] : relayBandLine(await read($, relayStatus), COLORS)
    // Read so the timer's writes redraw elapsed times and countdowns.
    await read($, tick)
    const now = await $.clock.now()

    const isAuto = (auto ?? autoByDefault) && override === null
    // A pick without a level: the turn's model has no row in auto's table, so the engine's effort went out.
    const effort = override ?? (isAuto ? (pick === null ? null : (pick.level ?? '기준 없음')) : engine)
    const burnout = burnoutMinutes(log, figures?.fiveHour, now)
    const line1 = statusParts(
      { model: modelId, effort, isOverridden: override !== null, isAuto, isUltracode, usage: figures, project: projectName, git: gitInfo, now, burnout, ...(session === undefined ? {} : { session }) },
      e.props.bodyColumns,
    )
    const line2 = activityParts(runningList, agentList, e.props.isWorking, now).join(SEPARATOR)
    const isIdle = runningList.length === 0 && line2.startsWith('·')
    // When the last request went out and what it carried, the cache's share of its input; mid-answer too.
    const request = requestSegments(requestTime(lastRequestTime), lastSample)

    const { Box, Text, Button } = $.ui.resolve(e)

    const segmentText = (segment: Segment) => <Text {...textStyle(segment)}>{segment.text}</Text>

    const slider = (
      // Two cells between every control, so a level's hotkey never runs into the label before it.
      <Box columnGap={2}>
        <Text dimColor>effort</Text>
        {EFFORT_LEVELS.map((level, i) => (
          <Button
            key={`effort-${level}`}
            plain
            hotkey={String(i + 1)}
            onPress={() => {
              void choose($, level)
            }}
          >
            {!isAuto && level === effort ? (
              <Text color={COLORS.effort} bold>
                {LEVEL_LABELS[level]}
              </Text>
            ) : (
              <Text>{LEVEL_LABELS[level]}</Text>
            )}
          </Button>
        ))}
        <Button
          key="effort-auto"
          plain
          hotkey="6"
          onPress={() => {
            void choose($, 'auto')
          }}
        >
          {isAuto ? (
            <Text color={COLORS.effort} bold>
              auto
            </Text>
          ) : (
            <Text>auto</Text>
          )}
        </Button>
        <Button
          key="effort-reset"
          plain
          hotkey="0"
          onPress={() => {
            void choose($, null)
          }}
        >
          <Text dimColor>엔진 설정</Text>
        </Button>
        <Text dimColor>숫자로 선택 · ctrl+x ctrl+e 닫기</Text>
      </Box>
    )

    // The sidebar shows the status in the band's place; the slider still opens here, where a bare digit picks.
    if (isSidebarUp) return pickerOpenedAt === null ? next(e) : <Box marginTop={1}>{slider}</Box>

    return (
      // A row of air above, from the transcript's last line. The row under the band is the engine's,
      // where its notices show, so the band does not reach into it.
      <Box flexDirection="column" marginTop={1}>
        <Box>
          {line1.map((part, i) => [
            i > 0 && <Text dimColor>{SEPARATOR}</Text>,
            part.map(segment =>
              // In the desktop app a Button is drawn as a button, padded: the value stands apart there
              // (2026-11-05). The app has an effort control of its own; the slider is the terminal's.
              segment.role === 'effort' && !isAppSurface(e.surface) ? (
                <Button
                  key="effort"
                  plain
                  action={EFFORT_KEY_ACTION}
                  onPress={() => {
                    void togglePicker($)
                  }}
                >
                  {segmentText(segment)}
                </Button>
              ) : segment.role === 'session' ? (
                <Button
                  key="band-session"
                  plain
                  onPress={() => {
                    void copySessionName($, id, peer)
                  }}
                >
                  {segmentText(segment)}
                </Button>
              ) : (
                segmentText(segment)
              ),
            ),
          ])}
        </Box>
        <Text wrap="truncate-end" {...(isIdle ? { dimColor: true } : { color: COLORS.running })}>
          {line2}
        </Text>
        {relay.length === 0 ? null : (
          <Text key="band-relay" wrap="truncate-end">
            {relay.map(segment => segmentText(segment))}
          </Text>
        )}
        {pickerOpenedAt !== null ? (
          slider
        ) : isNarrow ? null : (
          <Text dimColor wrap="truncate-end">
            {lastAnswer(turnList)}
          </Text>
        )}
        {request.length === 0 ? null : (
          // The last request on a line of its own, under the last answer's summary.
          <Box key="request">{request.map(segment => segmentText(segment))}</Box>
        )}
      </Box>
    )
  })
}
