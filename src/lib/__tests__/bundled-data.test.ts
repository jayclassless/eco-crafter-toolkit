import { readFileSync } from 'fs'
import { resolve } from 'path'

import { describe, it, expect } from 'vitest'

import { resolveBowDamageModel } from '@/components/price-calculator/gathering-calculator/gathering-data'
import { clearGameDataIndexesCache } from '@/lib/game-data-indexes'
import { createGameDataStore } from '@/stores/game-data-store'
import type { DatasetJson } from '@/types/dataset-json'

import { computeGathering, type GatheringTalentState } from '../gathering-calc'
import { parseDataset, validateDatasetJson } from '../import-dataset'
import { deriveTableModuleSlots } from '../module-slots'
import { normalizeModuleBonuses } from '../normalize-module-bonuses'

const BUNDLED = ['eco-v11', 'eco-v12', 'eco-v13', 'eco-v14'] as const

function load(id: string): DatasetJson {
  return JSON.parse(
    readFileSync(resolve(__dirname, `../../../public/data/${id}.json`), 'utf-8')
  ) as DatasetJson
}

describe('bundled eco-v12 dataset', () => {
  it('passes validation', () => {
    const result = validateDatasetJson(load('eco-v12'))

    if (!result.valid) {
      console.error('Validation errors:', result.errors.slice(0, 10))
    }
    expect(result.valid).toBe(true)
  })
})

// The shipped JSONs are ~3.5 MB each, so a re-extraction diff can't be reviewed
// by eye. These assertions are the review: they pin the shape and rough volume
// of the gathering data, so a parser regression that silently drops a category
// fails here rather than surfacing later as wrong prices.
// Housing power is parsed from a tooltip template that every version writes the
// same way. If that template ever moves, the parse yields nothing and the whole
// game silently looks unpowered — which reads as a perfectly plausible dataset.
// These pin it down.
describe.each(BUNDLED)('bundled %s housing power', (id) => {
  const furnishings = load(id).Items.filter((i) => i.HousingCategory != null)
  const powered = furnishings.filter((i) => i.HousingPowerType != null)

  it('marks a realistic share of furnishings as needing power', () => {
    // v11 has the fewest (90), v14 the most (99).
    expect(powered.length).toBeGreaterThanOrEqual(85)
    expect(powered.length).toBeLessThan(furnishings.length / 2)
  })

  it('uses every grid the game has, and nothing else', () => {
    const grids = new Set(powered.map((i) => i.HousingPowerType))
    expect([...grids].sort()).toEqual(['Electric', 'Heat', 'Mechanical'])
  })

  it('pairs a positive wattage with every power type', () => {
    for (const item of powered) {
      expect(item.HousingPowerWatts, item.Name).toBeGreaterThan(0)
    }
    // Fractional wattages are real (candles draw 0.2 W), so presence must be
    // tested on the type — a 0 sentinel would be indistinguishable.
    expect(
      furnishings.every((i) => i.HousingPowerType != null || i.HousingPowerWatts == null)
    ).toBe(true)
  })

  it('separates the powered appliance from its unpowered counterpart', () => {
    const byName = new Map(furnishings.map((i) => [i.Name, i]))
    expect(byName.get('RefrigeratorItem')?.HousingPowerType).toBe('Electric')
    expect(byName.get('IceboxItem')?.HousingPowerType).toBeUndefined()
  })

  it('never marks a generator as consuming power', () => {
    // Generators carry a power-grid component but produce rather than consume.
    for (const name of ['WindmillItem', 'WaterwheelItem']) {
      const item = load(id).Items.find((i) => i.Name === name)
      if (item?.HousingCategory != null) expect(item.HousingPowerType).toBeUndefined()
    }
  })
})

describe.each(BUNDLED)('bundled %s gathering data', (id) => {
  const data = load(id)
  const items = data.Items

  it('passes validation', () => {
    const result = validateDatasetJson(data)
    if (!result.valid) console.error('Validation errors:', result.errors.slice(0, 10))
    expect(result.valid).toBe(true)
  })

  it('carries every gathering category', () => {
    const rocks = items.filter((i) => (i.MinableHardness ?? 0) > 0)
    const excavatables = items.filter((i) => i.RequiresShovel)
    const carcasses = items.filter((i) => (i.AnimalHealth ?? 0) > 0)
    const clothing = items.filter((i) => (i.ClothingCalorieRate ?? 0) !== 0)

    expect(rocks.length).toBeGreaterThanOrEqual(10)
    expect(excavatables.length).toBeGreaterThanOrEqual(20)
    expect(carcasses.length).toBeGreaterThanOrEqual(10)
    expect(clothing.length).toBeGreaterThanOrEqual(10)
    expect(data.GatheringTools?.length ?? 0).toBeGreaterThanOrEqual(15)
    expect(data.TreeSpecies?.length ?? 0).toBeGreaterThanOrEqual(10)
  })

  it('never ships a rock with no rubble yield', () => {
    // v11's SlagBlock is Minable(4) with no AutoGen/Rubble/Slag.cs, so it
    // yields nothing at all. Emitting it would give the calculator a zero
    // divisor for items-per-block.
    for (const rock of items.filter((i) => (i.MinableHardness ?? 0) > 0)) {
      expect(rock.RubbleItemsPerBlock ?? 0).toBeGreaterThan(0)
      expect(rock.RubbleMaxItemsPerBlock ?? 0).toBeGreaterThanOrEqual(rock.RubbleItemsPerBlock ?? 0)
    }
  })

  it('keeps the gathering classes disjoint', () => {
    // gathering-calc classifies by "first non-zero field wins", which is only
    // safe while no item carries two of them.
    for (const i of items) {
      const classes = [
        (i.MinableHardness ?? 0) > 0,
        !!i.RequiresShovel,
        (i.AnimalHealth ?? 0) > 0,
      ].filter(Boolean)
      expect(
        classes.length,
        `${i.Name} belongs to ${classes.length} gathering classes`
      ).toBeLessThan(2)
    }
  })

  it('resolves every gathering cross-reference', () => {
    const itemNames = new Set(items.map((i) => i.Name))
    const skillNames = new Set(data.Skills.map((s) => s.Name))
    const talentNames = new Set(data.Skills.flatMap((s) => s.Talents.map((t) => t.Name)))

    for (const tool of data.GatheringTools ?? []) {
      expect(itemNames.has(tool.Name), `${tool.Name} is not an item`).toBe(true)
      expect(skillNames.has(tool.CalorieSkill), `${tool.CalorieSkill} is not a skill`).toBe(true)
      // A talent named here but absent from the dataset would render a toggle
      // the user could never legitimately turn on.
      if (tool.EfficiencyTalent) expect(talentNames.has(tool.EfficiencyTalent)).toBe(true)
      if (tool.StrengthTalent) expect(talentNames.has(tool.StrengthTalent)).toBe(true)
    }
    for (const species of data.TreeSpecies ?? []) {
      expect(itemNames.has(species.LogItem), `${species.LogItem} is not an item`).toBe(true)
      expect(species.TreeHealth).toBeGreaterThan(0)
      expect(species.LogsPerTreeMax).toBeGreaterThanOrEqual(species.LogsPerTreeMin)
    }
  })

  it('gives shovels and bows no efficiency talent', () => {
    // Their C# names the abstract ToolEfficiencyTalent, which belongs to no
    // talent group and is never granted, so it must be omitted rather than
    // shipped as a reference that can never resolve.
    for (const tool of data.GatheringTools ?? []) {
      if (tool.Kind === 'Shovel' || tool.Kind === 'Bow') {
        expect(tool.EfficiencyTalent, tool.Name).toBeUndefined()
      }
    }
  })

  it('scales pickaxe damage flatly and axe damage by the tool curve', () => {
    // Pickaxes override damage with ConstantValue(tier); axes and bows use
    // CreateDamageValue(), which the shared tool damage curve scales with level.
    const tools = data.GatheringTools ?? []
    for (const t of tools.filter((x) => x.Kind === 'Pickaxe')) {
      expect(t.DamageUsesToolCurve, t.Name).toBe(false)
    }
    for (const t of tools.filter((x) => x.Kind === 'Axe' || x.Kind === 'Bow')) {
      expect(t.DamageUsesToolCurve, t.Name).toBe(true)
    }
  })

  it('has no levelable gathering talents', () => {
    // The calculator models these as booleans. A future dataset that turned one
    // into a CappedMultiplicative would silently under-apply it.
    const gatheringTalents = new Set(
      (data.GatheringTools ?? []).flatMap((t) =>
        [t.EfficiencyTalent, t.StrengthTalent].filter((n): n is string => !!n)
      )
    )
    for (const skill of data.Skills) {
      for (const talent of skill.Talents) {
        if (!gatheringTalents.has(talent.Name)) continue
        const capped = (talent.Bonuses ?? []).some((b) => b.EffectType === 'CappedMultiplicative')
        expect(capped, `${talent.Name} became levelable`).toBe(false)
      }
    }
  })
})

// Nothing in the game's generated source states which slots a crafting table
// has, so the module UI infers a table's slots from the modules it accepts.
// That inference is only safe if the shipped data actually supports it — hence
// these assertions rather than an assumption in the component.
describe.each(BUNDLED)('bundled %s crafting-table module slots', (id) => {
  const data = load(id)
  const modulesByName = new Map(
    data.Items.filter((i) => i.IsPluginModule).map((i) => [
      i.Name,
      { ...normalizeModuleBonuses(i), isDeprecated: i.IsDeprecated === true },
    ])
  )
  const tablesWithModules = data.Items.filter(
    (i) => (i.CraftingTablePluginModules?.length ?? 0) > 0
  )

  it('never derives an empty slot set for a table that lists modules', () => {
    // An empty set would render a module popover with no rows at all — a dead
    // control the user can click but not use.
    expect(tablesWithModules.length).toBeGreaterThan(0)
    for (const table of tablesWithModules) {
      const candidates = (table.CraftingTablePluginModules ?? []).map((n) => modulesByName.get(n)!)
      expect(
        candidates.every(Boolean),
        `${table.Name} lists a module that isn't in the dataset`
      ).toBe(true)
      expect(deriveTableModuleSlots(candidates).length, table.Name).toBeGreaterThan(0)
    }
  })
})

describe('crafting-table module slots differ across versions', () => {
  it('derives one Specialty slot per legacy table and the four-slot set in v14', () => {
    const slotSets = (id: string) => {
      const data = load(id)
      const byName = new Map(
        data.Items.filter((i) => i.IsPluginModule).map((i) => [
          i.Name,
          { ...normalizeModuleBonuses(i), isDeprecated: i.IsDeprecated === true },
        ])
      )
      const counts = new Map<string, number>()
      for (const table of data.Items) {
        const names = table.CraftingTablePluginModules ?? []
        if (names.length === 0) continue
        const key = deriveTableModuleSlots(names.map((n) => byName.get(n)!))
          .map((s) => s.slot)
          .join('+')
        counts.set(key, (counts.get(key) ?? 0) + 1)
      }
      return Object.fromEntries([...counts].sort((a, b) => b[1] - a[1]))
    }

    // Every v11–v13 module normalizes to Specialty, so a legacy table derives
    // exactly one slot and the popover renders the single dropdown v13 always
    // had — no version branch in the UI.
    expect(slotSets('eco-v13')).toEqual({ Specialty: 60 })

    // v14.0.2, re-derived from the extractor output rather than transcribed.
    // 57 of 68 tables accept modules; the four non-uniform sets are what make
    // the "derive the slots, don't assume four" design necessary.
    //
    // 14.0.1 had a fifth set — the Anvil derived `Basic+Advanced+Modern` with
    // no Specialty, because the only Specialty module it offered was the
    // DEPRECATED `SmeltingBasicUpgradeItem`, which this derivation correctly
    // drops. 14.0.2 fixed the Anvil, Blast Furnace and Bloomery to offer the
    // live `SmeltingUpgradeItem` instead, so no table references a deprecated
    // module any more and the Anvil joins the all-four group.
    expect(slotSets('eco-v14')).toEqual({
      'Basic+Advanced+Modern+Specialty': 53,
      'Modern+Specialty': 2,
      'Basic+Specialty': 1,
      'Advanced+Specialty': 1,
    })
  })

  it('offers exactly one candidate for every v14 generic slot', () => {
    // The popover renders a checkbox instead of a dropdown when a slot has a
    // single candidate. That is keyed off the COUNT, so this assertion is what
    // says the checkbox path is the one v14 actually takes — and a future
    // dataset with two Basic modules degrades to a dropdown rather than
    // silently hiding one.
    const data = load('eco-v14')
    const byName = new Map(
      data.Items.filter((i) => i.IsPluginModule).map((i) => [
        i.Name,
        { ...normalizeModuleBonuses(i), isDeprecated: i.IsDeprecated === true },
      ])
    )
    for (const table of data.Items) {
      const names = table.CraftingTablePluginModules ?? []
      if (names.length === 0) continue
      for (const slot of deriveTableModuleSlots(names.map((n) => byName.get(n)!))) {
        if (slot.slot === 'Specialty') continue
        expect(slot.candidates.length, `${table.Name} / ${slot.slot}`).toBe(1)
      }
    }
  })
})

// `moduleFactor` resolves a module's skill scope against the INGREDIENT's own
// skill (Rule B, `dynamic-values.ts`), not the recipe's required skill (Rule A).
// That choice is only safe while the two rules can't disagree in a way that
// matters, which is a property of the shipped data rather than of the code.
describe.each(BUNDLED)('bundled %s module scope resolution (Rule B)', (id) => {
  it('never has a skilled recipe whose ingredient names a different real skill', () => {
    // The load-bearing invariant. Where the rules diverge at all, it is always
    // on a SKILL-LESS recipe (v14.0.2: 2770 skill-form elements, 138 diverge,
    // only 4 name a real skill — all on the two Kite recipes, which require no
    // skill). There, Rule B applies the module and Rule A would not, and test 2
    // confirmed in game that the module DOES apply. So Rule B is right on every
    // case that exists, and this asserts no counter-example has appeared.
    const data = load(id)
    const realSkills = new Set(data.Skills.map((s) => s.Name))
    const offenders: string[] = []
    for (const recipe of data.Recipes) {
      if (!recipe.RequiredSkill) continue
      for (const ing of recipe.Ingredients ?? []) {
        const scope = (ing.Quantity.Modifiers ?? []).find((m) => m.DynamicType === 'Module')?.Item
        if (!scope || scope === recipe.RequiredSkill) continue
        if (realSkills.has(scope)) offenders.push(`${recipe.Name}/${ing.ItemOrTag} → ${scope}`)
      }
    }
    expect(offenders).toEqual([])
  })
})

describe('bow damage end to end, per bundled dataset', () => {
  /** Real JSON -> parseDataset -> store -> catalog -> computeGathering, so a
   * break in any layer between the extractor and the arrow count shows up here
   * rather than only in a unit test of one of them. */
  function arrowsToKill(id: string, talents: Partial<GatheringTalentState>): number {
    const store = createGameDataStore()
    const parsed = parseDataset(load(id), 'ds-e2e')
    store.transaction(() => {
      for (const gc of parsed.gatheringConstants)
        store.setRow('gatheringConstants', gc.id, { ...gc })
      for (const t of parsed.talents) store.setRow('talents', t.id, { ...t })
      for (const b of parsed.talentBonuses) store.setRow('talentBonuses', b.id, { ...b })
    })
    clearGameDataIndexesCache(store)
    const model = resolveBowDamageModel(store, 'ds-e2e')

    const result = computeGathering({
      // Composite Bow at Hunting 7 on a wolf, the case the app used to get wrong.
      target: { kind: 'carcass', animalHealth: 5.5 },
      tool: { kind: 'Bow', baseCalories: 20, baseDamage: 1.5, damageUsesToolCurve: true },
      skillLevel: 7,
      talents: {
        efficiency: false,
        efficiencyValue: 0.8,
        strength: false,
        // The value the seeding layer would read for this dataset's Power Shot.
        strengthValue: model.era === 'bonus' ? 0 : 1,
        empower: false,
        empowerValue: 1,
        luckyBreak: false,
        deadeye: false,
        arrowRecovery: false,
        arrowRecoveryValue: 0.5,
        ...talents,
      },
      clothingCalorieMultiplier: 1,
      calorieCost: 20,
      hitRate: 1,
      headshot: true,
      arrowPrice: 0.5,
      bow: model,
    })!
    return result.lines[0].count
  }

  it.each(['eco-v11', 'eco-v12', 'eco-v13'] as const)('%s uses the pre-v14.1 maths', (id) => {
    // base 3, headshot x1.5 = 4.5 -> 2 arrows; Deadeye x2 = 6 -> 1.
    expect(arrowsToKill(id, {})).toBe(2)
    expect(arrowsToKill(id, { deadeye: true })).toBe(1)
  })

  it('eco-v14 needs two arrows with Power Shot where the old maths said one', () => {
    // The regression in plain sight: base 3 x 1.3 = 3.9, headshot x1.4 = 5.46,
    // which does not kill a 5.5 HP wolf. The old model gave (3 + 1) x 1.5 = 6.
    expect(arrowsToKill('eco-v14', { strength: true })).toBe(2)
    expect(arrowsToKill('eco-v14', {})).toBe(2)
    expect(arrowsToKill('eco-v14', { deadeye: true })).toBe(1)
    expect(arrowsToKill('eco-v14', { strength: true, deadeye: true })).toBe(1)
  })
})

describe('bundled GatheringConstants', () => {
  const talent = (id: string, name: string) =>
    load(id)
      .Skills.flatMap((sk) => sk.Talents)
      .find((t) => t.Name === name)

  it.each(BUNDLED)('%s ships the section', (id) => {
    const gc = load(id).GatheringConstants
    expect(gc).toBeDefined()
    expect(gc!.MaxTrunkPickupSize).toBe(5)
  })

  it.each(['eco-v11', 'eco-v12', 'eco-v13'] as const)(
    '%s carries the pre-v14.1 bow maths',
    (id) => {
      const gc = load(id).GatheringConstants!
      expect(gc.BowHeadshotMultiplier).toBe(1.5)
      expect(gc.BowHeadshotMultiplierDeadeye).toBe(2)
      // Matching talent shape: a plain value, no bonus.
      expect(talent(id, 'HuntingDeadeyeTalent')?.Bonuses).toBeUndefined()
      expect(talent(id, 'HuntingPowerShotTalent')?.Value).toBe(1)
    }
  )

  it('eco-v14 carries the bonus-era bow maths', () => {
    const gc = load('eco-v14').GatheringConstants!
    expect(gc.BowHeadshotMultiplier).toBe(1.4)
    // Deadeye is an additive bonus now, so there is no replacement multiplier.
    expect(gc.BowHeadshotMultiplierDeadeye).toBeUndefined()
    expect(talent('eco-v14', 'HuntingDeadeyeTalent')).toMatchObject({
      Value: 0,
      Bonuses: [{ Action: 'UseTool', EffectType: 'Additive', Value: 0.7 }],
    })
    expect(talent('eco-v14', 'HuntingPowerShotTalent')).toMatchObject({
      Value: 0,
      Bonuses: [{ Action: 'UseTool', EffectType: 'Multiplicative', Value: 1.3 }],
    })
  })

  it.each(BUNDLED)('%s declares exactly one bow era', (id) => {
    // The app picks its formula from the talent shape, so a dataset that looked
    // like both eras at once — or neither — would resolve arbitrarily.
    const hasReplacement = load(id).GatheringConstants?.BowHeadshotMultiplierDeadeye != null
    const hasBonus = (talent(id, 'HuntingDeadeyeTalent')?.Bonuses ?? []).some(
      (b) => b.Action === 'UseTool' && b.EffectType === 'Additive'
    )
    expect(hasReplacement).toBe(!hasBonus)
  })
})

// The whole reason gathering data is extracted per dataset rather than
// hardcoded: the same entity genuinely differs between game versions.
describe('gathering data differs across versions', () => {
  it('has a different Oak tree health in v11 and v13', () => {
    const oak = (id: string) => load(id).TreeSpecies?.find((s) => s.Name === 'Oak')?.TreeHealth
    expect(oak('eco-v11')).toBe(20)
    expect(oak('eco-v13')).toBe(30)
  })

  it('drops v11 Slag, which is minable but has no rubble', () => {
    const slag = (id: string) => load(id).Items.find((i) => i.Name === 'SlagItem')?.MinableHardness
    expect(slag('eco-v11')).toBeUndefined()
    expect(slag('eco-v13')).toBe(4)
  })

  it('models two tree species yielding the same log item', () => {
    // Redwood (15 HP, 0-75 logs) and Old-Growth Redwood (300 HP, 700-800 logs)
    // both yield RedwoodLogItem. Flattening health onto the item would silently
    // drop one of them, which is why TreeSpecies is its own section.
    const species = load('eco-v13').TreeSpecies ?? []
    const redwoods = species.filter((s) => s.LogItem === 'RedwoodLogItem')
    expect(redwoods.map((s) => s.Name).sort()).toEqual(['OldGrowthRedwood', 'Redwood'])
    expect(new Set(redwoods.map((s) => s.TreeHealth)).size).toBe(2)
  })

  it('models a second calorie-reducing slot alongside boots', () => {
    // Boots and one non-boot garment occupy different slots, so their rates
    // stack — which is why the clothing control has to be multi-select.
    //
    // WHICH garment that is changed in v14: the Work Backpack lost its
    // CalorieRate (it now grants CarriedSlots and more carry weight instead),
    // and the new Cloth Cape took over the role at -0.2. Verified against
    // eco-game-files/v14.0.1/.../WorkBackpack.cs — a real game change, not an
    // extraction gap.
    for (const id of ['eco-v11', 'eco-v12', 'eco-v13'] as const) {
      const rate = load(id).Items.find((i) => i.Name === 'WorkBackpackItem')?.ClothingCalorieRate
      expect(rate, id).toBe(-0.1)
    }
    const v14 = load('eco-v14').Items
    expect(v14.find((i) => i.Name === 'WorkBackpackItem')?.ClothingCalorieRate).toBeUndefined()
    expect(v14.find((i) => i.Name === 'ClothCapeItem')?.ClothingCalorieRate).toBe(-0.2)
  })

  it('keeps the same number of calorie-reducing garments in v14', () => {
    // 13 in every version — the backpack dropped out and the cape came in.
    for (const id of BUNDLED) {
      const n = load(id).Items.filter((i) => i.ClothingCalorieRate != null).length
      expect(n, id).toBe(13)
    }
  })
})

// Talent bonus scope. A bonus's scope clauses are RECIPE-LEVEL gates, ANDed
// together; none of them picks which element inside a matched recipe the effect
// lands on. `ItemTags` matches against the recipe's PRODUCTS. The extractor once
// read it as an ingredient filter for ResourceCost and ignored it outright for
// CraftTime/LaborCost, so a tag-only bonus leaked onto every recipe in the game.
// These pin all three code paths against the shipped JSON, where a scope
// regression is otherwise invisible.
//
// v11/v12 predate the bonus system entirely and carry no `Bonuses` at all.
const BONUS_SYSTEM = ['eco-v13', 'eco-v14'] as const

describe.each(BONUS_SYSTEM)('bundled %s talent bonus scope', (id) => {
  const data = load(id)
  const tagMembers = new Map(data.Tags.map((t) => [t.Name, new Set(t.AssociatedItems ?? [])]))
  const recipeByName = new Map(data.Recipes.map((r) => [r.Name, r]))

  /** Every recipe/element the synthetic modifier `refName` was attached to. */
  const attachedTo = (refName: string) => {
    const craftTime: string[] = []
    const labor: string[] = []
    const ingredients: string[] = []
    const products: string[] = []
    const has = (mods: { DynamicType: string; Item: string }[] | undefined) =>
      (mods ?? []).some((m) => m.DynamicType === 'Talent' && m.Item === refName)
    for (const r of data.Recipes) {
      if (has(r.CraftMinutes.Modifiers)) craftTime.push(r.Name)
      if (has(r.Labor.Modifiers)) labor.push(r.Name)
      for (const e of r.Ingredients) {
        if (has(e.Quantity.Modifiers)) ingredients.push(`${r.Name}/${e.ItemOrTag}`)
      }
      for (const e of r.Products) {
        if (has(e.Quantity.Modifiers)) products.push(`${r.Name}/${e.ItemOrTag}`)
      }
    }
    return { craftTime, labor, ingredients, products }
  }

  it('gates an ItemTags scope on products, not ingredients', () => {
    // Set in Stone: Masonry — ResourceCost x0.9, ItemTags {Constructable},
    // SkillTypes {Masonry}. Mortared Stone is made FROM Mortar and Rock, neither
    // Constructable; the tag is on the block it produces. Reading the tag as an
    // ingredient filter missed every recipe it should hit and instead hit the
    // ~28 that merely consume mortared blocks (signs, benches, doors).
    const hit = attachedTo('MasonrySetInStoneTalent:0')
    expect(hit.craftTime).toEqual([])
    expect(hit.labor).toEqual([])
    expect(hit.products).toEqual([])

    const constructable = tagMembers.get('Constructable')!
    const expected = data.Recipes.filter(
      (r) =>
        r.RequiredSkill === 'MasonrySkill' && r.Products.some((p) => constructable.has(p.ItemOrTag))
    ).map((r) => r.Name)
    expect(expected).toContain('MortaredStoneRecipe')
    expect(new Set(hit.ingredients.map((s) => s.split('/')[0]))).toEqual(new Set(expected))
  })

  it('does not leak a tag-only CraftTime bonus onto every recipe', () => {
    // Homegrown: Baking — CraftTime x0.7, ItemTags {BakedVegetable} and NOTHING
    // else. With the tag clause dropped, scope resolution fell through to "all
    // recipes", so any build that took a Baking talent crafted the entire game
    // 30% faster.
    const hit = attachedTo('BakingHomegrownTalent:0')
    expect(hit.ingredients).toEqual([])
    expect(hit.products).toEqual([])
    expect(hit.craftTime.length).toBeGreaterThan(0)
    expect(hit.craftTime.length).toBeLessThan(data.Recipes.length / 10)

    const baked = tagMembers.get('BakedVegetable')!
    for (const name of hit.craftTime) {
      const r = recipeByName.get(name)!
      expect(r.Products.some((p) => baked.has(p.ItemOrTag))).toBe(true)
    }
  })

  it('attaches an Additive Yield bonus to products', () => {
    // Mineral Baking: Masonry — Yield +1 on the Quicklime recipe. `Yield` was
    // absent from the extractor's action allowlist, so all six of the game's
    // Yield bonuses were parsed into the dataset and then attached to nothing.
    const hit = attachedTo('MasonryMineralBakingTalent:0')
    expect(hit.products).toEqual(['QuicklimeRecipe/QuicklimeItem'])
    expect(hit.ingredients).toEqual([])
    expect(hit.craftTime).toEqual([])
    expect(hit.labor).toEqual([])
  })

  it('keeps a recipe the game writes as a padded typeof in the bonus scope', () => {
    // Stuff It: Advanced Baking — CraftTime x0.7 on five named recipes. The game
    // writes the third as `typeof(StuffedTurkeyRecipe )`, which the extractor's
    // `typeof(\w+)` patterns skipped, so Stuffed Turkey silently lost the bonus.
    const hit = attachedTo('AdvancedBakingStuffItTalent:0')
    expect(hit.craftTime.sort()).toEqual([
      'BearclawRecipe',
      'ElkWellingtonRecipe',
      'MacaronsRecipe',
      'PirozhokRecipe',
      'StuffedTurkeyRecipe',
    ])
  })

  it('emits a modifier for every price-relevant bonus whose scope resolves', () => {
    // A bonus that resolves to a non-empty recipe set but attaches nothing means
    // an action fell out of the allowlist, or a scope clause was silently
    // dropped. Bonuses scoped on an empty tag are the deliberate exception:
    // `Vehicles`, `Parts` and `Crafting Table` are declared as tags but never
    // applied to any item, so nothing can match them and those talents do
    // nothing in vanilla either.
    const PRICE_RELEVANT = new Set(['ResourceCost', 'CraftTime', 'LaborCost', 'Yield'])
    const orphans: string[] = []
    for (const skill of data.Skills) {
      for (const talent of skill.Talents) {
        const bonuses = talent.Bonuses ?? []
        for (let i = 0; i < bonuses.length; i++) {
          const b = bonuses[i]
          if (!PRICE_RELEVANT.has(b.Action)) continue
          const tags = b.Scope?.ItemTags ?? []
          if (tags.some((t) => (tagMembers.get(t)?.size ?? 0) === 0)) continue
          const refName = `${talent.Name}:${i}`
          const hit = attachedTo(refName)
          const total =
            hit.craftTime.length + hit.labor.length + hit.ingredients.length + hit.products.length
          if (total === 0) orphans.push(`${refName} (${b.Action})`)
        }
      }
    }
    expect(orphans).toEqual([])
  })
})

// Housing data feeds the Housing Score browsers. Same rationale as the
// gathering block above: these assertions are the review of a multi-MB
// re-extraction, so they pin the exact counts and the two parser rules that
// are easiest to break silently.
describe.each(BUNDLED)('bundled %s housing data', (id) => {
  const data = load(id)
  const items = data.Items
  const categories = data.RoomCategories ?? []
  const tiers = data.RoomTiers ?? []
  const byName = new Map(items.map((i) => [i.Name, i]))

  it('ships the full room category and tier tables', () => {
    expect(categories).toHaveLength(10)
    expect(tiers.map((t) => t.Tier)).toEqual([0, 1, 2, 3, 4, 5])
    for (const tier of tiers) {
      expect(tier.SoftCap).toBeLessThan(tier.HardCap)
      expect(tier.DiminishingReturnPercent).toBeGreaterThan(0)
      expect(tier.DiminishingReturnPercent).toBeLessThan(1)
    }
  })

  it('has exactly one negating category and three support-only categories', () => {
    expect(categories.filter((c) => c.NegatesValue).map((c) => c.Name)).toEqual(['Industrial'])
    expect(
      categories
        .filter((c) => !c.CanBeRoomCategory)
        .map((c) => c.Name)
        .sort()
    ).toEqual(['Decoration', 'Lighting', 'Seating'])
  })

  it('parses a literal color where the game has one, and leaves the rest empty', () => {
    for (const cat of categories) {
      if (cat.Color !== '') expect(cat.Color).toMatch(/^#[0-9A-F]{6}$/)
    }
    // Cultural is the one category with no color of its own; the UI falls
    // back to the default text color for it.
    expect(categories.filter((c) => c.Color === '').map((c) => c.Name)).toEqual(['Cultural'])
  })

  it('ships a plausible number of furnishings, all with a known category', () => {
    const housing = items.filter((i) => i.HousingCategory)
    // v11 has the smallest set (396 after excluding hidden/QA objects).
    expect(housing.length).toBeGreaterThanOrEqual(390)
    const names = new Set(categories.map((c) => c.Name))
    for (const item of housing) {
      expect(names.has(item.HousingCategory!)).toBe(true)
      // 0 is real (the plaques); 1 means no penalty. Outside [0,1] would
      // amplify repeats instead of diminishing them.
      for (const m of [
        item.HousingDiminishingReturnMultiplier,
        item.HousingDiminishingMultiplierAcrossFullProperty,
      ]) {
        expect(m).toBeGreaterThanOrEqual(0)
        expect(m).toBeLessThanOrEqual(1)
      }
    }
  })

  it('excludes the hidden QA housing probes', () => {
    // These are [Category("Hidden")]/[Tag("NotInBrowser")] test objects that a
    // player can never obtain; shipping them would inflate every category.
    for (const name of ['BathroomItem', 'BedroomItem', 'KitchenroomItem', 'LivingroomItem']) {
      expect(byName.get(name)?.HousingCategory).toBeUndefined()
    }
  })

  it('ships exactly 46 room materials with a stable tier distribution', () => {
    const materials = items.filter((i) => i.BuildingBlockTier != null)
    expect(materials).toHaveLength(46)
    const histogram: Record<number, number> = {}
    for (const m of materials)
      histogram[m.BuildingBlockTier!] = (histogram[m.BuildingBlockTier!] ?? 0) + 1
    // Identical across all four game versions — any drift is a parser change.
    expect(histogram).toEqual({ 0: 5, 1: 1, 2: 7, 3: 6, 4: 2, 5: 25 })
  })

  it('takes the highest tier across a material’s block forms', () => {
    // Curtains: one untiered base block in AutoGen/Block plus 16 tier-5 wall
    // forms in AutoGen/Forms. Max is what a player actually builds with.
    for (const name of ['CottonCurtainsItem', 'NylonCurtainsItem', 'WoolCurtainsItem']) {
      expect(byName.get(name)?.BuildingBlockTier).toBe(5)
    }
    // The converse: these have no Forms file at all, one untiered block each,
    // so tier 0 is real game data rather than a failed parse.
    for (const name of ['MortaredBasaltItem', 'MortaredGneissItem', 'MortaredShaleItem']) {
      expect(byName.get(name)?.BuildingBlockTier).toBe(0)
    }
  })

  it('reads the block tier, not the item’s tech tier', () => {
    // 7 room materials carry no [Tier] attribute at all, so an extractor that
    // read the tech tier would silently report 0 for them.
    expect(byName.get('BrickItem')?.BuildingBlockTier).toBe(3)
    expect(byName.get('AdobeItem')?.BuildingBlockTier).toBe(1)
    expect(byName.get('GardenGravelItem')?.BuildingBlockTier).toBe(0)
    expect(byName.get('ZenGardenItem')?.BuildingBlockTier).toBe(0)
  })
})

// The whole reason housing data ships per dataset rather than as app constants.
// If these ever collapse to one value, someone has hardcoded v14's numbers.
describe('housing data differs across versions', () => {
  const tierRate = (id: string) => load(id).RoomTiers![0].DiminishingReturnPercent
  const decorationSupport = (id: string) =>
    load(id).RoomCategories!.find((c) => c.Name === 'Decoration')!.MaxSupportPercentOfPrimary

  it('changed the room tier diminishing rate in v12 and again in v13', () => {
    expect(tierRate('eco-v11')).toBeCloseTo(0.5)
    expect(tierRate('eco-v12')).toBeCloseTo(0.35)
    expect(tierRate('eco-v13')).toBeCloseTo(0.65)
    expect(tierRate('eco-v14')).toBeCloseTo(0.65)
  })

  it('raised how much Decoration can support a room in v12', () => {
    expect(decorationSupport('eco-v11')).toBeCloseTo(0.2)
    expect(decorationSupport('eco-v12')).toBeCloseTo(0.5)
    expect(decorationSupport('eco-v14')).toBeCloseTo(0.5)
  })

  it('added furnishings in later versions', () => {
    const count = (id: string) => load(id).Items.filter((i) => i.HousingCategory).length
    expect(count('eco-v11')).toBe(396)
    expect(count('eco-v12')).toBe(478)
    expect(count('eco-v13')).toBe(478)
    expect(count('eco-v14')).toBe(486)
  })
})

// The game occasionally pads a type reference -- `typeof( SimmeredMeatItem)` --
// and every `typeof(\w+)` pattern in the extractor used to skip it, dropping
// the element without a warning. Present in every bundled version.
describe.each(BUNDLED)('bundled %s padded typeof references', (id) => {
  it('keeps Simmered Meat in the Culinary Research Paper Advanced Meat recipe', () => {
    const recipe = load(id).Recipes.find(
      (r) => r.Name === 'CulinaryResearchPaperAdvancedMeatRecipe'
    )!
    expect(recipe.Ingredients.map((i) => i.ItemOrTag)).toContain('SimmeredMeatItem')
  })
})

// Item display names come from the `LocDisplayName` in the attribute block above
// each class. Handwritten files sometimes declare a whole item on one line
// (`[Serialized, LocDisplayName("Town Claim Stake")] public class …`), and the
// extractor once walked straight through such a line into the *next* item's
// attributes — so Country and Federation Claim Stakes (and, from 14.3.1, the
// Town Exclave Stake) all shipped as "Town Claim Stake". A collision like that
// is invisible in a 5 MB diff, so pin uniqueness: the game itself only reuses a
// name for the solid and liquid forms of Chemical Waste.
const GENUINE_DUPLICATE_NAMES = new Set(['Chemical Waste'])

describe.each(BUNDLED)('bundled %s item display names', (id) => {
  const items = load(id).Items
  const nameOf = (name: string) => items.find((i) => i.Name === name)?.LocalizedName['en-US']

  it('gives each item its own en-US name', () => {
    const byDisplay = new Map<string, string[]>()
    for (const item of items) {
      const display = item.LocalizedName['en-US']
      byDisplay.set(display, [...(byDisplay.get(display) ?? []), item.Name])
    }
    const collisions = [...byDisplay].filter(
      ([display, names]) => names.length > 1 && !GENUINE_DUPLICATE_NAMES.has(display)
    )
    expect(collisions).toEqual([])
  })

  it('names one-line settlement stake declarations after themselves', () => {
    expect(nameOf('TownClaimStakeItem')).toBe('Town Claim Stake')
    expect(nameOf('CountryClaimStakeItem')).toBe('Country Claim Stake')
    expect(nameOf('FederationClaimStakeItem')).toBe('Federation Claim Stake')
  })
})

describe('bundled eco-v14 exclave stake names', () => {
  const items = load('eco-v14').Items
  const nameOf = (name: string) => items.find((i) => i.Name === name)?.LocalizedName['en-US']

  // Exclave stakes arrived in 14.3.1, declared directly under the one-line
  // claim stakes — the exact layout that used to leak the neighbour's name.
  it('names each exclave stake after itself', () => {
    expect(nameOf('TownExclaveStakeItem')).toBe('Town Exclave Stake')
    expect(nameOf('CountryExclaveStakeItem')).toBe('Country Exclave Stake')
    expect(nameOf('FederationExclaveStakeItem')).toBe('Federation Exclave Stake')
  })
})

// Craft time feeds price through the crafting table's per-minute cost. Skill-less
// recipes pass their time bare (`CreateCraftTimeValue(0.2f)`) rather than as a
// named `start:` argument, and the extractor once read that form as 0 — so ~80
// recipes per version silently dropped their table cost. Every recipe in the
// game sets a time, so a 0 here is always a parse failure.
describe.each(BUNDLED)('bundled %s recipe craft times', (id) => {
  const recipes = load(id).Recipes
  const craftTime = (name: string) => recipes.find((r) => r.Name === name)?.CraftMinutes.BaseValue

  it('gives every recipe a positive base craft time', () => {
    const zero = recipes.filter((r) => !(r.CraftMinutes.BaseValue > 0)).map((r) => r.Name)
    expect(zero).toEqual([])
  })

  it('reads the bare skill-less form', () => {
    expect(craftTime('BoardsRecipe')).toBe(0.2)
    expect(craftTime('WorkbenchRecipe')).toBeGreaterThan(0)
  })

  it('carries the family time onto its alternate recipes', () => {
    // Hardwood/Softwood Boards join the Boards family via AddTagProduct and
    // declare no time of their own.
    expect(craftTime('HardwoodBoardsRecipe')).toBe(0.2)
    expect(craftTime('SoftwoodBoardsRecipe')).toBe(0.2)
  })

  it('gives every recipe with craft-time modifiers a base for them to scale', () => {
    const skilled = recipes.filter((r) => r.CraftMinutes.Modifiers.length > 0)
    expect(skilled.length).toBeGreaterThan(900)
    for (const r of skilled) expect(r.CraftMinutes.BaseValue, r.Name).toBeGreaterThan(0)
  })
})

describe('bundled eco-v14 Oil Paint craft time', () => {
  // 14.3.1 moved Oil Paint to the Workbench, switching it from the named to the
  // bare form while keeping 0.8 minutes — the regression that exposed the bug.
  it('keeps its 0.8 minutes after moving to the skill-less form', () => {
    const recipe = load('eco-v14').Recipes.find((r) => r.Name === 'OilPaintRecipe')!
    expect(recipe.CraftingTable).toBe('WorkbenchItem')
    expect(recipe.CraftMinutes.BaseValue).toBe(0.8)
  })
})
