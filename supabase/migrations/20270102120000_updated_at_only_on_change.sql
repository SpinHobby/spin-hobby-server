-- The Square sync writes every product and count again on each pass, changed or not. updated_at now moves only when something did change:
-- the home page's "Recently sold" goes by it, and so do the dates in the sitemap.
drop trigger if exists catalog_products_set_updated_at on public.catalog_products;
create trigger catalog_products_set_updated_at before update on public.catalog_products
  for each row
  when (
    new.source <> 'square'
    or (new.name, new.description, new.category, new.category_ids, new.default_variation_id, new.is_active, new.is_visible)
       is distinct from
       (old.name, old.description, old.category, old.category_ids, old.default_variation_id, old.is_active, old.is_visible)
  )
  execute procedure public.set_updated_at();

-- For a count, updated_at is when the quantity last changed: for a sold-out item, when it ran out. The dates held so far are those of the
-- last sync, so each starts from its latest paid order here, or from when the product was added.
drop trigger if exists inventory_set_updated_at on public.inventory_snapshots;
update public.inventory_snapshots i
   set updated_at = coalesce(
     (select max(o.paid_at)
        from public.order_items oi
        join public.orders o on o.id = oi.order_id
       where oi.square_variation_id = i.square_variation_id),
     (select v.created_at from public.catalog_variations v where v.square_variation_id = i.square_variation_id),
     i.updated_at
   );
create trigger inventory_set_updated_at before update on public.inventory_snapshots
  for each row
  when (new.quantity is distinct from old.quantity)
  execute procedure public.set_updated_at();
