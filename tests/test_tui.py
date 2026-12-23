"""Mouse and keyboard interaction in the terminal, without opening a browser."""

import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from textual.widgets import Input, ListView

from geosnap.settings import OnlineSettings, Settings, TimezoneSettings
from geosnap.tui.app import GeoSnapApp
from geosnap.tui.screens.case_places import CasePlacesScreen
from geosnap.tui.screens.project_setup import ProjectSetupScreen
from geosnap.tui.widgets import ChoiceList, ContentArea


class TerminalTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.inputs = root / "input"
        self.inputs.mkdir()
        settings = Settings(
            online=OnlineSettings(enabled=False), timezone=TimezoneSettings("Europe/Berlin")
        )
        self.app = GeoSnapApp(settings, root)

    def assert_control_visible(self, control, body):
        self.assertIn(control.region, body.scrollable_content_region)
        # A docked footer can cover a field even if the body contains it.
        x, y = control.region.center
        hit, _ = self.app.screen.get_widget_at(int(x), int(y))
        self.assertIn(control, hit.ancestors_with_self)

    async def test_project_and_place_fields_stay_above_the_feedback(self):
        (self.inputs / "track.kml").write_text("<kml/>", encoding="utf-8")
        async with self.app.run_test(size=(60, 20)) as pilot:
            await pilot.press("enter")
            setup = self.app.screen
            body = setup.query_one("#content")
            name = setup.query_one("#project-name")
            name.value = "x" * 1200
            await pilot.pause()
            self.assert_control_visible(name, body)
            self.assertGreater(setup.query_one("#name-feedback-area").max_scroll_y, 0)
            name.value = ""
            await pilot.pause()
            switch = setup.query_one("#remove-duplicates")
            switch.scroll_visible(animate=False)
            await pilot.pause()
            self.assert_control_visible(switch, body)
            await pilot.click(switch, offset=(switch.region.width // 2, 1))
            self.assertTrue(switch.value)
            for width, height in ((60, 20), (80, 24)):
                await pilot.resize_terminal(width, height)
                button = setup.query_one("#case-places-button")
                button.focus()
                await pilot.wait_for_scheduled_animations()
                self.assert_control_visible(button, body)
                await pilot.press("enter")
                dialog = self.app.screen
                self.assertIsInstance(dialog, CasePlacesScreen)
                fields = dialog.query_one("#case-places-body")
                self.assertGreater(fields.max_scroll_y, 0)
                for index, field in enumerate(dialog.query(".case-place-input")):
                    if index:
                        await pilot.press("tab")
                    await pilot.wait_for_scheduled_animations()
                    self.assertIs(self.app.focused, field)
                    self.assert_control_visible(field, fields)
                await pilot.press("escape")
                self.assertIs(self.app.screen, setup)

    async def test_hover_is_passive_and_clicking_marks_does_not_open_files(self):
        for name in ("a.kml", "b.kml", "c.kml"):
            (self.inputs / name).write_text("<kml/>", encoding="utf-8")
        async with self.app.run_test(size=(80, 24)) as pilot:
            screen = self.app.screen
            files = screen.query_one(ListView)
            row = screen.query_one("#file-3")
            before = row.region
            for offset in ((1, 0), (12, 0), (2, 0)):
                await pilot.hover(row, offset=offset)
                self.assertEqual(row.region, before)
                self.assertIs(self.app.focused, files)
                self.assertEqual(files.index, 0)
                self.assertFalse(screen.marked_files)
            await pilot.click("#file-2", offset=(12, 0), button=3)
            self.assertIs(self.app.screen, screen)
            await pilot.click("#file-3 .file-mark", offset=(1, 0))
            self.assertEqual(files.index, 2)
            self.assertEqual(screen.marked_files, {self.inputs / "c.kml"})
            await pilot.press("space")
            self.assertFalse(screen.marked_files)
            await pilot.click("#file-3", offset=(1, 0))
            await pilot.click("#file-1", offset=(1, 0))
            await pilot.click("#file-2", offset=(12, 0))
            self.assertIsInstance(self.app.screen, ProjectSetupScreen)
            self.assertEqual(
                self.app.screen.source_paths, [self.inputs / "a.kml", self.inputs / "c.kml"]
            )

    async def test_paging_and_refresh_keep_the_active_file_visible(self):
        for index in range(25):
            (self.inputs / f"track_{index:02}_{'a' * 70}.kml").touch()
        async with self.app.run_test(size=(60, 20)) as pilot:
            screen = self.app.screen
            for key in ("pagedown", "pagedown", "pageup"):
                await pilot.press(key)
                files = screen.query_one(ListView)
                viewport = screen.query_one(ContentArea).scrollable_content_region
                self.assertGreater(files.index, 0)
                self.assertIn(files.highlighted_child.region, viewport.shrink(files.dock_gutter))
            selected = screen.input_files[files.index]
            await pilot.press("space")
            (self.inputs / "a.kml").touch()
            await pilot.press("r")
            files = screen.query_one(ListView)
            self.assertEqual(screen.input_files[files.index], selected)
            self.assertEqual(screen.marked_files, {selected})
            viewport = screen.query_one(ContentArea).scrollable_content_region
            self.assertIn(files.highlighted_child.region, viewport.shrink(files.dock_gutter))

    async def test_dropdown_does_not_cover_the_field_or_steal_focus(self):
        (self.inputs / "a.kml").write_text("<kml/>", encoding="utf-8")
        async with self.app.run_test(size=(60, 20)) as pilot:
            await pilot.press("enter")
            for selector in ("#source-colour-1", "#display-zone"):
                field = self.app.screen.query_one(selector)
                field.scroll_visible(animate=False)
                await pilot.pause()
                before = field.value
                await pilot.click(field.query_one(".choice-toggle"), offset=(1, 1))
                choices = field.query_one(ChoiceList)
                self.assertTrue(field.choices_open)
                self.assertFalse(choices.region.overlaps(field.region))
                await pilot.hover(choices, offset=(6, 2))
                self.assertEqual(field.value, before)
                self.assertIs(self.app.focused, field.query_one(Input))
                if selector == "#source-colour-1":
                    await pilot.click(choices, offset=(6, 2))
                    self.assertEqual(field.value, "orange")
                else:
                    await pilot.press("escape")
                    self.assertEqual(field.value, before)
                self.assertFalse(field.choices_open)
                self.assertIs(self.app.focused, field.query_one(Input))
