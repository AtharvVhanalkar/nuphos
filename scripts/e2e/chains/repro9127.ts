// Temporary: repeats the mouse click on a visualization's Insert to reproduce #9127. Never merged.
import { chain } from '../chain.ts'
import { artifacts, until } from '../processes.ts'
import { signInScenarios } from '../sign-in-scenarios.ts'
import { newTask, send } from '../ui.ts'

chain('repro-9127', [
  ...signInScenarios,
  {
    name: 'click Insert on a fresh visualization, many times',
    run: async (page) => {
      let misses = 0
      let runs = 0
      const end = Date.now() + 8 * 60_000

      await page.evaluate(() => {
        const log: string[] = ((window as unknown as { presses: string[] }).presses = [])
        for (const type of ['pointerdown', 'click'])
          document.addEventListener(
            type,
            (e) => {
              const at = e as PointerEvent
              const el = e.target as HTMLElement
              log.push(`${type} ${el.tagName} ${el.getAttribute('data-testid') ?? el.className} ${at.clientX},${at.clientY}`)
            },
            true,
          )
      })
      while (Date.now() < end && misses < 3) {
        runs++
        await newTask(page)
        await send(page, `Chart it E2E_VISUALIZE:9 E2E_DELIVERY:visualize${runs}`)
        await page.getByText(`ACK E2E_DELIVERY:visualize${runs}`, { exact: true }).waitFor()
        const chart = page.frameLocator('[data-testid="visualize-frame"]:visible >> nth=0')

        await chart.getByText('VIS_OK').waitFor()
        const insert = chart.getByRole('button', { name: 'Insert' })
        const composer = page.getByRole('textbox', { name: 'Message' })
        const filled = async () =>
          /Show weekly signups/.test(
            await composer.evaluate((box) =>
              box instanceof HTMLTextAreaElement ? box.value : (box.textContent ?? ''),
            ),
          )

        await page.evaluate(() => ((window as unknown as { presses: string[] }).presses.length = 0))
        await insert.click()
        try {
          await until('Insert fills the composer', filled, 10_000)
        } catch {
          misses++
          const parent = await page.evaluate(() => (window as unknown as { presses: string[] }).presses)
          const frame = await page.locator('[data-testid="visualize-frame"]:visible').first().boundingBox()
          const button = await insert.boundingBox()
          console.log(`MISS run=${runs} parent=${JSON.stringify(parent)} frame=${JSON.stringify(frame)} button=${JSON.stringify(button)}`)
          await page.screenshot({ path: `${artifacts}/miss-${runs}.png` })
          await insert.click()
          console.log(`MISS run=${runs} second click filled=${await filled()}`)
        }
        await composer.fill('')
      }
      console.log(`RESULT runs=${runs} misses=${misses}`)
      if (misses) throw new Error(`${misses} of ${runs} clicks missed`)
    },
  },
])
