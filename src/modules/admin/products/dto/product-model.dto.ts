import { AppError } from '../../../../common/errors.js';
import { Rule } from '../../../../common/validation/decorators.js';
import {
  heightMm,
  modelKind,
  modelLabel,
  modelUrl,
  posterUrl,
  type ModelKind,
} from '../product-model.js';

/** A product's 3D model, set by staff. The whole model is sent each time: what is left out goes back to its default. */
export class ProductModelDto {
  /** The model file's web address: https (http://localhost outside production), at most 2,000 characters, ending in .glb. */
  @Rule(modelUrl)
  url!: string;

  /** What the model is: `box` (built from photos of the box), `scan` (measured from many photos) or `ai` (made by AI from photos). */
  @Rule(modelKind)
  kind!: ModelKind;

  /** The sentence shown to shoppers with the model, saying what it is: 10 to 300 characters. */
  @Rule(modelLabel)
  label!: string;

  /** The item's real height in millimetres (5 to 3000), or null when not known: the shop then offers no AR view. */
  @Rule(heightMm)
  heightMm: number | null = null;

  /** An optional still picture of the model (same address rules as `url`, any picture type). */
  @Rule(posterUrl)
  posterUrl: string | null = null;

  /** Kept but not shown on the website. */
  @Rule((value) => {
    if (value === undefined) return false;
    if (typeof value !== 'boolean') throw new AppError('"hidden" must be true or false.');
    return value;
  })
  hidden = false;
}
