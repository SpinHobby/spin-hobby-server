import { afterAll, describe, expect, it } from 'vitest';
import { seedProduct } from '../support/harness.js';
import { startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http, pglite, staff, shopper } = shop;

describe('shop categories', () => {
  const ids: Record<string, string> = {};
  const create = (name: string, parentId?: string) =>
    http
      .post('/admin/categories')
      .set('Authorization', staff.auth)
      .send({ name, parentId: parentId ?? null });

  it('builds a tree of categories and subcategories of any depth', async () => {
    await http
      .post('/admin/categories')
      .set('Authorization', shopper.auth)
      .send({ name: 'Nope' })
      .expect(403);
    ids.figures = (await create('Figures').expect(200)).body.category.id;
    ids.scale = (await create('Scale Figures', ids.figures).expect(200)).body.category.id;
    ids.prize = (await create('Prize Figures', ids.figures).expect(200)).body.category.id;
    ids.limited = (await create('Limited Editions', ids.scale).expect(200)).body.category.id; // 3rd level
    ids.goods = (await create('Goods').expect(200)).body.category.id;
    await create('  scale   figures ', ids.figures).expect(409, {
      success: false,
      error: 'A category with that name already exists here.',
    });
    await create('Scale Figures', ids.goods).expect(200); // same name under a different parent is fine
    await create('', ids.figures).expect(400);
    await create('Orphan', '00000000-0000-4000-8000-000000000000').expect(404);
    const list = (await http.get('/admin/categories').set('Authorization', staff.auth).expect(200))
      .body.categories;
    expect(
      list.filter((c: any) => c.parentId === ids.figures).map((c: any) => [c.name, c.sortOrder]),
    ).toEqual([
      ['Scale Figures', 0],
      ['Prize Figures', 1],
    ]);
  });

  it('prevents loops and reorders siblings', async () => {
    await http
      .put(`/admin/categories/${ids.figures}`)
      .set('Authorization', staff.auth)
      .send({ parentId: ids.limited })
      .expect(400, { success: false, error: "A category can't be moved inside itself." });
    await http
      .put(`/admin/categories/${ids.figures}`)
      .set('Authorization', staff.auth)
      .send({ parentId: ids.figures })
      .expect(400);
    await http
      .put('/admin/categories/reorder')
      .set('Authorization', staff.auth)
      .send({ ids: [ids.prize, ids.scale] })
      .expect(200);
    const kids = (await http.get('/categories')).body.categories.filter(
      (c: any) => c.parentId === ids.figures,
    );
    expect(kids.map((c: any) => c.name)).toEqual(['Prize Figures', 'Scale Figures']);
  });

  it('assigns products (single and bulk) and exposes the category to the storefront', async () => {
    await http
      .patch('/admin/products/FIG1')
      .set('Authorization', staff.auth)
      .send({ category_id: 'not-a-uuid' })
      .expect(400);
    await http
      .patch('/admin/products/FIG1')
      .set('Authorization', staff.auth)
      .send({ category_id: ids.limited })
      .expect(200);
    const bulk = await http
      .post('/admin/products/bulk-category')
      .set('Authorization', staff.auth)
      .send({ ids: ['PRZ1', 'CHB1', 'NOPE'], categoryId: ids.prize })
      .expect(200);
    expect(bulk.body.updated).toBe(2);
    const fig = (await http.get('/square/catalog/FIG1')).body.item;
    expect(fig).toMatchObject({ category: 'Limited Editions', categoryId: ids.limited });
    const counts = Object.fromEntries(
      (await http.get('/admin/categories').set('Authorization', staff.auth)).body.categories.map(
        (c: any) => [c.name, c.productCount],
      ),
    );
    expect(counts).toMatchObject({ 'Limited Editions': 1, 'Prize Figures': 2, Figures: 0 });
    // Storefront: totals roll up into parents, and a parent filter includes its whole branch.
    const facets = (await http.get('/products/facets')).body;
    const totals = Object.fromEntries(facets.shopCategories.map((c: any) => [c.name, c.total]));
    expect(totals).toEqual({
      Figures: 3,
      'Scale Figures': 1,
      'Limited Editions': 1,
      'Prize Figures': 2,
    });
    expect(
      (await http.get(`/products?categoryId=${ids.figures}&limit=60`)).body.items
        .map((p: any) => p.id)
        .sort(),
    ).toEqual(['CHB1', 'FIG1', 'PRZ1']);
    expect(
      (await http.get(`/products?categoryId=${ids.scale}`)).body.items.map((p: any) => p.id),
    ).toEqual(['FIG1']);
    expect(
      (await http.get('/products?q=limited%20editions')).body.items.map((p: any) => p.id),
    ).toEqual(['FIG1']); // search matches category names
  });

  it('hides a hidden branch from storefront navigation', async () => {
    await http
      .put(`/admin/categories/${ids.scale}`)
      .set('Authorization', staff.auth)
      .send({ isVisible: false })
      .expect(200);
    const names = (await http.get('/homepage')).body.categories.map((c: any) => c.name);
    expect(names).toContain('Prize Figures');
    expect(names).not.toContain('Limited Editions'); // child of the hidden category
    await http
      .put(`/admin/categories/${ids.scale}`)
      .set('Authorization', staff.auth)
      .send({ isVisible: true, name: 'Scale Figures 1/7' })
      .expect(200);
    expect((await http.get('/categories')).body.categories.map((c: any) => c.name)).toContain(
      'Scale Figures 1/7',
    );
  });

  it('deletes a branch and leaves its products uncategorised', async () => {
    const res = await http
      .delete(`/admin/categories/${ids.figures}`)
      .set('Authorization', staff.auth)
      .expect(200);
    expect(res.body).toEqual({ success: true, deletedCategories: 4, uncategorisedProducts: 3 });
    expect((await http.get('/square/catalog/FIG1')).body.item).toMatchObject({
      categoryId: null,
      category: 'Scale Figures',
    }); // back to the Square category
    expect((await http.get('/categories')).body.categories.map((c: any) => c.name).sort()).toEqual([
      'Goods',
      'Scale Figures',
    ]);
  });

  it('says how many items of each category can be bought or pre-ordered now', async () => {
    const top = (await create('Keychains').expect(200)).body.category.id;
    const soldOut = (await create('Only Sold Out', top).expect(200)).body.category.id;
    const preorder = (await create('Only Pre-orders', top).expect(200)).body.category.id;
    const closed = (await create('Only Closed Pre-orders', top).expect(200)).body.category.id;
    const mixed = (await create('Mixed', top).expect(200)).body.category.id;
    const base = { category: 'Keychains', priceCents: 1200 };
    const photo = (id: string) => ({ id, name: id, image: `https://img/${id}.jpg` });
    const pre = {
      availability: 'preorder' as const,
      orderBy: new Date(Date.now() + 20 * 86_400_000).toISOString(),
    };
    const past = { ...pre, orderBy: new Date(Date.now() - 20 * 86_400_000).toISOString() };
    await seedProduct(pglite, { ...base, ...photo('KS1'), stock: 0 });
    await seedProduct(pglite, { ...base, ...photo('KP1'), ...pre });
    await seedProduct(pglite, { ...base, ...photo('KC1'), ...past });
    await seedProduct(pglite, { ...base, ...photo('KM1'), stock: 0 });
    await seedProduct(pglite, { ...base, ...photo('KM2'), ...pre });
    await seedProduct(pglite, { ...base, ...photo('KM3'), stock: 12 });
    await seedProduct(pglite, { ...base, ...photo('KM4'), stock: 2 }); // low stock can still be bought
    await seedProduct(pglite, { ...base, ...photo('KM5'), stock: 5, priceCents: 0 }); // no price yet
    // hidden from the website: in neither number
    await seedProduct(pglite, { ...base, ...photo('KM6'), stock: 5, availability: 'hidden' });
    await seedProduct(pglite, { ...base, ...photo('KM7'), ...past });
    await seedProduct(pglite, { ...base, ...photo('KM8'), ...pre, priceCents: 0 }); // open, but no price yet
    for (const [categoryId, products] of [
      [soldOut, ['KS1']],
      [preorder, ['KP1']],
      [closed, ['KC1']],
      [mixed, ['KM1', 'KM2', 'KM3', 'KM4', 'KM5', 'KM6', 'KM7', 'KM8']],
    ] as const)
      await http
        .post('/admin/products/bulk-category')
        .set('Authorization', staff.auth)
        .send({ ids: products, categoryId })
        .expect(200);

    const { shopCategories } = (await http.get('/products/facets').expect(200)).body;
    // a category nobody can buy from now is still listed, with 0; a parent counts its whole branch
    expect(
      Object.fromEntries(shopCategories.map((c: any) => [c.name, [c.total, c.buyable]])),
    ).toEqual({
      Keychains: [10, 4],
      'Only Sold Out': [1, 0],
      'Only Pre-orders': [1, 1],
      'Only Closed Pre-orders': [1, 0],
      Mixed: [7, 3],
    });
    // the same items as the lists show: the buyable filter's, and the priced ones of the pre-orders section
    for (const c of shopCategories) {
      const list = `/products?categoryId=${c.id}`;
      const buyable = await http.get(`${list}&buyable=true`).expect(200);
      const preorders = await http.get(`${list}&group=preorders&min=0.01`).expect(200);
      expect(buyable.body.total + preorders.body.total, c.name).toBe(c.buyable);
    }
  });
});
