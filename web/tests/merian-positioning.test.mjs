test("Research sections have unique deep-learning, playground and evidence-lab anchors", () => {
  const page = read("app/research/page.tsx");
  for (const id of ["deep-learning", "playground", "evidence-lab"]) assert.equal(page.split('id="' + id + '"').length - 1, 1, id);
});
