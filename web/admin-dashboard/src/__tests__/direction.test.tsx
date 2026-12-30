import { afterEach, describe, expect, test } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import i18n from "@/i18n";
import { Direction } from "@/components/Direction";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

// Tabbed pages (Marketing, Ratings, App Experience, Categories) and everything nested in them
// follow the language direction: Radix tabs stamp dir="ltr" when no direction is provided.

const page = () =>
  render(
    <Direction>
      <Tabs defaultValue="a" data-testid="tabs">
        <TabsList>
          <TabsTrigger value="a">A</TabsTrigger>
          <TabsTrigger value="b">B</TabsTrigger>
        </TabsList>
        <TabsContent value="a">
          <div data-testid="nested">filters</div>
        </TabsContent>
      </Tabs>
    </Direction>,
  );

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage("en");
});

describe("direction", () => {
  test("Arabic: tabs and their nested content are right-to-left; switching language updates them", async () => {
    await i18n.changeLanguage("ar");
    page();
    expect(screen.getByTestId("tabs").getAttribute("dir")).toBe("rtl");
    expect(screen.getByTestId("nested").closest("[dir]")!.getAttribute("dir")).toBe("rtl");
    await act(async () => {
      await i18n.changeLanguage("en");
    });
    expect(screen.getByTestId("tabs").getAttribute("dir")).toBe("ltr");
  });
});
