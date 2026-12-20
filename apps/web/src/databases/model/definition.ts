import type { PropertyDefinition, SelectOption } from '@twigpage/schema/api'
import { lostEntries, rebaseFields, rebaseList } from '../../lib/rebase.ts'

type WithOptions = PropertyDefinition & { config: { options: SelectOption[] } }
const hasOptions = (definition: PropertyDefinition): definition is WithOptions => 'options' in definition.config

/**
 * Puts the changes a person made to a property (`before` to `mine`) on top of what somebody else has made of it
 * meanwhile (`now`). Options are merged one by one, so that none that was added or renamed is lost.
 */
export function rebaseDefinition(
  before: PropertyDefinition,
  mine: PropertyDefinition,
  now: PropertyDefinition,
): PropertyDefinition {
  if (mine.type === before.type && now.type === before.type)
    return withDefault({
      type: now.type,
      config: rebaseFields<object>(before.config, mine.config, now.config),
    } as PropertyDefinition)
  // Settings belong to a type, and the type that this person has chosen comes first. Only options fit several types.
  const kept = mine.type === before.type ? now : mine
  if (!hasOptions(before) || !hasOptions(mine) || !hasOptions(now)) return kept
  const options = rebaseList(before.config.options, mine.config.options, now.config.options)
  return withDefault({
    type: kept.type,
    config: {
      ...kept.config,
      // Options of others come without the group that a status needs, or with one that the other types do not have.
      options: options.map((option) => ({
        ...common(option),
        ...(kept.type === 'status' ? { group: 'group' in option ? option.group : 'todo' } : {}),
      })),
    },
  } as PropertyDefinition)
}

/** What an option has in every type. */
const common = ({ id, name, color }: SelectOption) => ({ id, name, color })

/** One person can have removed the option that another one has made the default of a status. */
function withDefault(definition: PropertyDefinition): PropertyDefinition {
  if (definition.type !== 'status') return definition
  const { options, defaultOptionId } = definition.config
  if (options.some((option) => option.id === defaultOptionId)) return definition
  return { ...definition, config: { options, defaultOptionId: null } }
}

/** Names of the options that a person has added or changed and that are missing in `result`. */
export function lostOptions(
  before: PropertyDefinition,
  mine: PropertyDefinition,
  result: PropertyDefinition,
): string[] {
  const optionsOf = (definition: PropertyDefinition): readonly SelectOption[] => {
    if (!hasOptions(definition)) return []
    // A new type alone changes the group of every option; that is no work on the option itself.
    return before.type === mine.type ? definition.config.options : definition.config.options.map(common)
  }
  return lostEntries(optionsOf(before), optionsOf(mine), optionsOf(result)).map((option) => option.name)
}
