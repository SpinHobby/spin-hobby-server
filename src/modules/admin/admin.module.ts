import { ChannelPhotosService } from './products/channel-photos.service.js';
import { RewardsModule } from '../rewards/rewards.module.js';
import { PhotoAltsService } from './products/photo-alts.service.js';
import { PhotoFramesService } from './products/photo-frames.service.js';
import { PhotoFocusService } from './products/photo-focus.service.js';
import { CatalogHealthController } from './products/catalog-health.controller.js';
import { CatalogHealthService } from './products/catalog-health.service.js';
import { CharacterHealthController } from './products/character-health.controller.js';
import { CharacterHealthService } from './products/character-health.service.js';
import { AdminRequestsController } from './requests/admin-requests.controller.js';
import { AdminRequestsService } from './requests/admin-requests.service.js';
import { WebsitePhotosService } from './products/website-photos.service.js';
import { AdminPhotoBackgroundsController } from './products/admin-photo-backgrounds.controller.js';
import { PhotoBackgroundsService } from './products/photo-backgrounds.service.js';
import { AdminProductBackgroundsController } from './products/admin-product-backgrounds.controller.js';
import { ProductBackgroundsService } from './products/product-backgrounds.service.js';
import { ProductPhotosController } from './products/product-photos.controller.js';
import { AdminProductModelsController } from './products/admin-product-models.controller.js';
import { ProductModelsService } from './products/product-models.service.js';
import { AdminModelJobsController } from './model-jobs/admin-model-jobs.controller.js';
import { GleamshelfModelJobsController } from './model-jobs/gleamshelf-model-jobs.controller.js';
import { ModelJobsService } from './model-jobs/model-jobs.service.js';
import { ModelFiles } from './model-jobs/model-files.js';
import { JobNewsController } from './job-news/job-news.controller.js';
import { watchJobRoutes } from './job-news/job-news.middleware.js';
import { GleamshelfFacePointsController } from './products/gleamshelf-face-points.controller.js';
import { FacePointsService } from './products/face-points.service.js';
import { type MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import { GoogleDriveModule } from '../../integrations/google-drive/google-drive.module.js';
import { AdminAccountsController } from './accounts/admin-accounts.controller.js';
import { AdminAccountsService } from './accounts/admin-accounts.service.js';
import { AdminAuditController } from './audit/admin-audit.controller.js';
import { AdminAuditService } from './audit/admin-audit.service.js';
import { FxModule } from '../../integrations/fx/fx.module.js';
import { EmailModule } from '../../integrations/email/email.module.js';
import { PayPalModule } from '../../integrations/paypal/paypal.module.js';
import { SquareModule } from '../../integrations/square/square.module.js';
import { StorageModule } from '../../integrations/storage/storage.module.js';
import { CatalogModule } from '../catalog/catalog.module.js';
import { RemindersModule } from '../reminders/reminders.module.js';
import { SquareSyncModule } from '../square-sync/square-sync.module.js';
import { StoreModule } from '../store/store.module.js';
import { AdminLog } from './admin-log.service.js';
import { DiscountsModule } from '../discounts/discounts.module.js';
import { AdminDiscountsController } from './discounts/admin-discounts.controller.js';
import { AdminImportsController } from './imports/admin-imports.controller.js';
import { GleamshelfController } from './imports/gleamshelf.controller.js';
import { GleamshelfTokenGuard } from './imports/gleamshelf-token.guard.js';
import { ImportsService } from './imports/imports.service.js';
import { ImportsStatsService } from './imports/imports-stats.service.js';
import { AdminPhotoJobsController } from './imports/admin-photo-jobs.controller.js';
import { PhotoJobsService } from './imports/photo-jobs.service.js';
import { AdminListingJobsController } from './imports/admin-listing-jobs.controller.js';
import { ListingJobsService } from './imports/listing-jobs.service.js';
import { AdminDescribeJobsController } from './imports/admin-describe-jobs.controller.js';
import { DescribeJobsService } from './imports/describe-jobs.service.js';
import { BarcodeFindingsService } from './imports/barcode-findings.service.js';
import { AdminBarcodesController } from './imports/admin-barcodes.controller.js';
import { AdminCategoriesController } from './categories/admin-categories.controller.js';
import { AdminCategoriesService } from './categories/admin-categories.service.js';
import { CategorySortingService } from './categories/category-sorting.service.js';
import { AdminDashboardController } from './dashboard/admin-dashboard.controller.js';
import { AdminDashboardService } from './dashboard/admin-dashboard.service.js';
import { AdminEventsController } from './events/admin-events.controller.js';
import { AdminEventsService } from './events/admin-events.service.js';
import {
  AdminBoothPhotosController,
  BoothPhotosController,
} from './events/booth-photos.controller.js';
import { BoothPhotosService } from './events/booth-photos.service.js';
import { AdminReviewsController } from './reviews/admin-reviews.controller.js';
import {
  AdminSearchController,
  AdminSynonymsController,
} from './search/admin-search.controller.js';
import { AdminSearchService } from './search/admin-search.service.js';
import { AdminReviewsService } from './reviews/admin-reviews.service.js';
import { AdminHomepageController } from './homepage/admin-homepage.controller.js';
import { AdminHomepageService } from './homepage/admin-homepage.service.js';
import { AdminMerchController } from './merch/admin-merch.controller.js';
import { AdminMerchService } from './merch/admin-merch.service.js';
import { AdminOrdersController } from './orders/admin-orders.controller.js';
import { AdminOrdersService } from './orders/admin-orders.service.js';
import { OrdersExportService } from './orders/orders-export.service.js';
import { OrderRefundsService } from './orders/order-refunds.service.js';
import { RefundCheckService } from './orders/refund-check.service.js';
import { OrdersModule } from '../orders/orders.module.js';
import { AdminPickupController } from './orders/admin-pickup.controller.js';
import { AdminPickupService } from './orders/admin-pickup.service.js';
import { ShippingModule } from '../shipping/shipping.module.js';
import { ShippingLabelsController } from './orders/shipping-labels.controller.js';
import { ShippingLabelsService } from './orders/shipping-labels.service.js';
import { AdminShippingController } from './shipping/admin-shipping.controller.js';
import { AdminShippingService } from './shipping/admin-shipping.service.js';
import { AdminProductsController } from './products/admin-products.controller.js';
import { AdminProductsService } from './products/admin-products.service.js';
import { CatalogSearchService } from './products/catalog-search.service.js';
import { LabelsService } from './products/labels.service.js';
import { AdminSeriesController } from './series/admin-series.controller.js';
import { SeriesService } from './series/series.service.js';
import { ProductTransferService } from './products/product-transfer.service.js';
import { QuickAddService } from './products/quick-add.service.js';
import { SquarePhotosService } from './products/square-photos.service.js';
import { AdminSettingsController } from './settings/admin-settings.controller.js';
import { AdminSettingsService } from './settings/admin-settings.service.js';
import { AdminSquareController } from './square/admin-square.controller.js';
import { AdminSquareService } from './square/admin-square.service.js';
import { AssistantModule } from '../assistant/assistant.module.js';
import { ProductListsController } from './product-lists/product-lists.controller.js';
import { ProductListsService } from './product-lists/product-lists.service.js';
import { ProductCodesService } from './product-lists/product-codes.service.js';
import { ReceiptsController } from './receipts/receipts.controller.js';
import { ReceiptReaderController } from './receipts/receipt-reader.controller.js';
import { ReceiptsService } from './receipts/receipts.service.js';
import { ReceiptsExportService } from './receipts/receipts-export.service.js';
import { ReceiptDrive } from './receipts/receipt-drive.service.js';
import { ReceiptReaderGuard, ReceiptReadersService } from './receipts/receipt-readers.service.js';

/** The staff/owner admin API: dashboard, products, orders, homepage, categories and merchandise. */
@Module({
  imports: [
    RewardsModule,
    OrdersModule,
    RemindersModule,
    AssistantModule,
    DiscountsModule,
    CatalogModule,
    GoogleDriveModule,
    FxModule,
    EmailModule,
    PayPalModule,
    SquareModule,
    StorageModule,
    StoreModule,
    ShippingModule,
    SquareSyncModule,
  ],
  controllers: [
    AdminDiscountsController,
    ProductPhotosController,
    AdminAuditController,
    AdminAccountsController,
    AdminDashboardController,
    AdminProductsController,
    CatalogHealthController,
    CharacterHealthController,
    AdminOrdersController,
    AdminPickupController,
    ShippingLabelsController,
    AdminShippingController,
    AdminCategoriesController,
    AdminMerchController,
    AdminSettingsController,
    AdminHomepageController,
    AdminRequestsController,
    AdminEventsController,
    AdminBoothPhotosController,
    BoothPhotosController,
    AdminReviewsController,
    AdminSearchController,
    AdminSynonymsController,
    AdminSquareController,
    AdminSeriesController,
    AdminImportsController,
    AdminPhotoJobsController,
    AdminPhotoBackgroundsController,
    AdminProductBackgroundsController,
    AdminProductModelsController,
    AdminListingJobsController,
    AdminDescribeJobsController,
    AdminBarcodesController,
    GleamshelfController,
    AdminModelJobsController,
    GleamshelfModelJobsController,
    JobNewsController,
    GleamshelfFacePointsController,
    ProductListsController,
    ReceiptsController,
    ReceiptReaderController,
  ],
  providers: [
    AdminLog,
    ProductModelsService,
    ModelJobsService,
    ModelFiles,
    AdminAuditService,
    AdminAccountsService,
    ImportsService,
    ImportsStatsService,
    PhotoJobsService,
    ListingJobsService,
    DescribeJobsService,
    BarcodeFindingsService,
    GleamshelfTokenGuard,
    SeriesService,
    CatalogSearchService,
    LabelsService,
    AdminDashboardService,
    AdminProductsService,
    ProductTransferService,
    QuickAddService,
    SquarePhotosService,
    PhotoBackgroundsService,
    ProductBackgroundsService,
    ChannelPhotosService,
    PhotoAltsService,
    PhotoFramesService,
    PhotoFocusService,
    FacePointsService,
    CatalogHealthService,
    CharacterHealthService,
    AdminRequestsService,
    WebsitePhotosService,
    AdminMerchService,
    AdminCategoriesService,
    CategorySortingService,
    AdminOrdersService,
    OrdersExportService,
    OrderRefundsService,
    RefundCheckService,
    AdminPickupService,
    ShippingLabelsService,
    AdminShippingService,
    AdminSettingsService,
    AdminHomepageService,
    AdminEventsService,
    BoothPhotosService,
    AdminReviewsService,
    AdminSearchService,
    AdminSquareService,
    ProductListsService,
    ProductCodesService,
    ReceiptsService,
    ReceiptsExportService,
    ReceiptDrive,
    ReceiptReadersService,
    ReceiptReaderGuard,
  ],
  // what the eBay module builds on: product photos, the photos picked for eBay, and the admin log
  exports: [
    AdminLog,
    SquarePhotosService,
    ChannelPhotosService,
    PhotoBackgroundsService,
    ProductBackgroundsService,
  ],
})
export class AdminModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    watchJobRoutes(consumer);
  }
}
