import { cleanup } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import "../../src/styles.css";
import { boardProject, renderBoard } from "../helpers/board";
import { objective } from "../helpers/fixtures";

afterEach(cleanup);

it("keeps the phone search field focused when clearing a restored query", async () => {
  await page.viewport(402, 668);
  renderBoard(boardProject([objective("infra/codec")]));
  await page.getByRole("button", { name: "Search objectives" }).click();
  const search = page.getByRole("searchbox");
  await search.fill("codec");
  await page.getByRole("button", { name: /^Issues/ }).click();
  await page.getByRole("button", { name: "Objectives" }).click();
  await expect.element(search).toHaveValue("codec");
  await search.fill("");
  await expect.element(search).toHaveFocus();
});
