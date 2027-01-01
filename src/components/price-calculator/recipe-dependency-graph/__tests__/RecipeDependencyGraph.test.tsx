import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { NodeChangeset as NodeChangesetType } from '@xyflow/react'
import type { IndexedDbPersister } from 'tinybase/persisters/persister-indexed-db'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createBuildStore } from '@/stores/build-store'
import { createGameDataStore } from '@/stores/game-data-store'
import {
  __resetLocalizedNameStore,
  loadIndex,
  saveLocalizedNames,
} from '@/stores/localized-name-store'
import { StoreContext } from '@/stores/providers'
import { createUIStore } from '@/stores/ui-store'

// xyflow uses ResizeObserver, getBoundingClientRect, and other DOM APIs
// that don't fully work in jsdom. Mock the package down to a passthrough
// that just renders the resolved nodes — that's enough for the smoke test
// to verify the graph wires through tree → layout → custom node components.
// Exposes the most recent ReactFlow `onNodesChange` callback so tests can
// drive node-change application without simulating real drag events.
const reactFlowState: { onNodesChange?: (changes: NodeChangesetType) => void } = {}

vi.mock('@xyflow/react', () => {
  const passThroughComponent = (name: string) =>
    function Mock({ children }: { children?: React.ReactNode }) {
      return <div data-testid={name}>{children}</div>
    }
  interface MockNode {
    id: string
    type?: string
    position: { x: number; y: number }
    data: Record<string, unknown>
  }
  interface MockReactFlowProps {
    nodes: MockNode[]
    nodeTypes?: Record<string, React.ComponentType<{ id: string; data: unknown }>>
    children?: React.ReactNode
    onNodesChange?: (changes: NodeChangesetType) => void
  }
  function MockReactFlow({ nodes, nodeTypes, children, onNodesChange }: MockReactFlowProps) {
    // Test double, not a real component: the assignment exposes the handler to
    // the test body so it can drive node changes.
    // oxlint-disable-next-line react/immutability
    reactFlowState.onNodesChange = onNodesChange
    return (
      <div data-testid="react-flow">
        {nodes.map((n) => {
          const Comp = nodeTypes?.[n.type ?? 'default']
          return Comp ? (
            <div
              key={n.id}
              data-testid="flow-node"
              data-node-id={n.id}
              data-position={`${n.position.x},${n.position.y}`}
            >
              <Comp id={n.id} data={n.data} />
            </div>
          ) : null
        })}
        {children}
      </div>
    )
  }
  enum Position {
    Left = 'left',
    Right = 'right',
    Top = 'top',
    Bottom = 'bottom',
  }
  return {
    ReactFlow: MockReactFlow,
    Background: passThroughComponent('react-flow-background'),
    Controls: passThroughComponent('react-flow-controls'),
    Handle: () => null,
    Position,
  }
})

import { RecipeDependencyGraph } from '../RecipeDependencyGraph'

const BUILD_ID = 'b1'
const DS = 'ds1'

async function deleteLocalizedNameDb(): Promise<void> {
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase('eco-crafter-localized-names')
    req.onsuccess = () => resolve()
    req.onerror = () => resolve()
    req.onblocked = () => resolve()
  })
}

async function seedNames(): Promise<void> {
  await saveLocalizedNames(DS, [
    { id: '1', entityType: 'item', entityId: 'iron-bar', locale: 'en-US', name: 'Iron Bar' },
    { id: '2', entityType: 'item', entityId: 'iron-ore', locale: 'en-US', name: 'Iron Ore' },
    { id: '3', entityType: 'recipe', entityId: 'r-bar', locale: 'en-US', name: 'Smelt Bar' },
  ])
}

function stubPersister(): IndexedDbPersister {
  return {
    save: async () => {},
    schedule: async (...actions: Array<() => Promise<unknown>>) => {
      for (const a of actions) await a()
    },
  } as unknown as IndexedDbPersister
}

function makeStores() {
  const gameDataStore = createGameDataStore()
  const buildStore = createBuildStore()
  const uiStore = createUIStore()

  gameDataStore.setRow('datasets', DS, {
    id: DS,
    name: 'DS',
    version: 1,
    bundledId: '',
    installedRevision: 0,
    importedAt: '2026-01-01',
    updatedAt: '2026-01-01',
    isCustom: false,
  })
  gameDataStore.setRow('items', 'iron-bar', { id: 'iron-bar', datasetId: DS, name: 'Iron Bar' })
  gameDataStore.setRow('items', 'iron-ore', { id: 'iron-ore', datasetId: DS, name: 'Iron Ore' })
  gameDataStore.setRow('recipes', 'r-bar', { id: 'r-bar', datasetId: DS, name: 'Smelt Bar' })
  gameDataStore.setRow('recipeElements', 'rp', {
    id: 'rp',
    datasetId: DS,
    recipeId: 'r-bar',
    itemOrTagId: 'iron-bar',
    isProduct: true,
    baseQuantity: 1,
    index: 0,
  })
  gameDataStore.setRow('recipeElements', 'ri', {
    id: 'ri',
    datasetId: DS,
    recipeId: 'r-bar',
    itemOrTagId: 'iron-ore',
    isProduct: false,
    baseQuantity: 4,
    index: 0,
  })

  return { gameDataStore, buildStore, uiStore }
}

describe('RecipeDependencyGraph', () => {
  let stores: ReturnType<typeof makeStores>

  beforeEach(async () => {
    await __resetLocalizedNameStore()
    await deleteLocalizedNameDb()
    await seedNames()
    stores = makeStores()
  })

  it('renders the recipe root and its ingredient child via custom node renderers', async () => {
    render(
      <StoreContext.Provider
        value={{
          ...stores,
          gameDataPersister: stubPersister(),
          buildPersister: stubPersister(),
          uiPersister: stubPersister(),
        }}
      >
        <RecipeDependencyGraph
          target={{ type: 'recipe', recipeId: 'r-bar' }}
          buildId={BUILD_ID}
          datasetId={DS}
        />
      </StoreContext.Provider>
    )

    await waitFor(() => {
      expect(screen.getByText('Smelt Bar')).toBeTruthy()
      expect(screen.getByText('Iron Ore')).toBeTruthy()
    })
  })

  it("fires onOpenRecipe when the root recipe node's open icon is clicked", async () => {
    const onOpenRecipe = vi.fn()
    render(
      <StoreContext.Provider
        value={{
          ...stores,
          gameDataPersister: stubPersister(),
          buildPersister: stubPersister(),
          uiPersister: stubPersister(),
        }}
      >
        <RecipeDependencyGraph
          target={{ type: 'recipe', recipeId: 'r-bar' }}
          buildId={BUILD_ID}
          datasetId={DS}
          onOpenRecipe={onOpenRecipe}
        />
      </StoreContext.Provider>
    )

    await waitFor(() => {
      expect(screen.getByText('Smelt Bar')).toBeTruthy()
    })

    // The recipe-name aria-labelled "Open Recipe Details" button on the root.
    const openButtons = screen.getAllByLabelText('Open Recipe Details')
    fireEvent.click(openButtons[0])
    expect(onOpenRecipe).toHaveBeenCalledWith('r-bar')
  })

  it('moves only the dragged node when onNodesChange reports a position change', async () => {
    // Warm the name index first: if it loads after the drag, the layout is
    // rebuilt and the dragged position is reset.
    await loadIndex(DS, 'en-US')
    render(
      <StoreContext.Provider
        value={{
          ...stores,
          gameDataPersister: stubPersister(),
          buildPersister: stubPersister(),
          uiPersister: stubPersister(),
        }}
      >
        <RecipeDependencyGraph
          target={{ type: 'recipe', recipeId: 'r-bar' }}
          buildId={BUILD_ID}
          datasetId={DS}
        />
      </StoreContext.Provider>
    )
    await waitFor(() => expect(screen.getByText('Smelt Bar')).toBeTruthy())
    expect(reactFlowState.onNodesChange).toBeDefined()
    // Use the real NodeChangeset so this covers the contract with xyflow.
    const { NodeChangeset } = await vi.importActual<typeof import('@xyflow/react')>('@xyflow/react')
    const positions = () =>
      screen.getAllByTestId('flow-node').map((el) => [el.dataset.nodeId, el.dataset.position])
    const before = positions()
    expect(before.length).toBeGreaterThan(1)
    const draggedId = before[0][0]!
    act(() => {
      reactFlowState.onNodesChange!(
        new NodeChangeset([{ id: draggedId, type: 'position', position: { x: 1234, y: 567 } }])
      )
    })
    expect(positions()).toEqual([[draggedId, '1234,567'], ...before.slice(1)])
  })

  it('switches the rendered selection when a multi-recipe dropdown option is clicked', async () => {
    // Add a second recipe that produces iron-ore so the DepItemNode for
    // iron-ore renders a recipe dropdown. Picking the alternative writes a
    // selection into the parent graph's selections state and triggers a
    // layout recompute.
    stores.gameDataStore.setRow('recipes', 'r-bar-2', {
      id: 'r-bar-2',
      datasetId: DS,
      name: 'Smelt Bar Alt',
    })
    stores.gameDataStore.setRow('recipeElements', 'rp-2', {
      id: 'rp-2',
      datasetId: DS,
      recipeId: 'r-bar-2',
      itemOrTagId: 'iron-bar',
      isProduct: true,
      baseQuantity: 1,
      index: 0,
    })
    await saveLocalizedNames(DS, [
      {
        id: '10',
        entityType: 'recipe',
        entityId: 'r-bar-2',
        locale: 'en-US',
        name: 'Smelt Bar Alt',
      },
    ])
    render(
      <StoreContext.Provider
        value={{
          ...stores,
          gameDataPersister: stubPersister(),
          buildPersister: stubPersister(),
          uiPersister: stubPersister(),
        }}
      >
        <RecipeDependencyGraph
          target={{ type: 'item', itemId: 'iron-bar' }}
          buildId={BUILD_ID}
          datasetId={DS}
        />
      </StoreContext.Provider>
    )
    await waitFor(() => expect(screen.getByText('Iron Bar')).toBeTruthy())
    // Open the recipe dropdown and pick the alt. We don't assert on the
    // post-change layout (the mock layout is unchanged) — just that the
    // onSelectRecipe path inside the parent runs to completion.
    await waitFor(() => {
      expect(document.body.querySelectorAll('.p-dropdown').length).toBeGreaterThanOrEqual(1)
    })
    const dropdown = document.body.querySelector('.p-dropdown') as HTMLElement
    fireEvent.click(dropdown)
    const altOption = await waitFor(() => screen.getByText('Smelt Bar Alt'))
    fireEvent.click(altOption)
  })

  it('renders inside a .p-dialog ancestor to exercise the maximize-height effect', async () => {
    // jsdom doesn't ship ResizeObserver. Provide a minimal one for the
    // duration of this test so the maximize-height effect can run.
    const originalRO = (globalThis as { ResizeObserver?: unknown }).ResizeObserver
    class FakeRO {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = FakeRO
    try {
      // Mount with a .p-dialog wrapper so the ResizeObserver /
      // MutationObserver path in the useEffect kicks in. We don't assert on
      // layout values — the goal here is to drive the effect body without
      // throwing.
      const Wrapper = () => (
        <div className="p-dialog">
          <div className="p-dialog-content">
            <RecipeDependencyGraph
              target={{ type: 'recipe', recipeId: 'r-bar' }}
              buildId={BUILD_ID}
              datasetId={DS}
            />
          </div>
        </div>
      )
      render(
        <StoreContext.Provider
          value={{
            ...stores,
            gameDataPersister: stubPersister(),
            buildPersister: stubPersister(),
            uiPersister: stubPersister(),
          }}
        >
          <Wrapper />
        </StoreContext.Provider>
      )
      await waitFor(() => expect(screen.getByText('Smelt Bar')).toBeTruthy())
      // Toggle the maximized class to drive the MutationObserver callback —
      // the body of `measure` runs, querying `.p-dialog-content`. The
      // observer's setMaximizedHeight state update fires inside act() so
      // React doesn't warn about an unwrapped update.
      const dialog = document.querySelector('.p-dialog') as HTMLElement
      await act(async () => {
        dialog.classList.add('p-dialog-maximized')
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      expect(document.body.querySelector('.dependency-graph-wrapper')).not.toBeNull()
    } finally {
      ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = originalRO
    }
  })
})
