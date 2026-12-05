import { useState, type ComponentProps } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { workspacePath } from './workspace-paths';
import { notify } from '../../components/ui/feedback';
import type { WorkspaceRole } from './workspace-navigation';
import { AdminOverview, Applications, CompanyCredentials, DiscrepancyManagement } from './admin';
import AccessControlScreen from './admin/access-control/AccessControlPage';
import AdminAuditReport from './admin/audit/AdminAuditReport';
import { OrganisationProfilePage } from './admin/OrganisationProfilePage';
import {
  SupplierOverview,
  RegisterBatch,
  IngredientBatches,
  IngredientBatchDetail,
  InformationRequests,
  SelectiveDisclosure,
  SupplierCredential,
} from './supplier';
import {
  ManufacturerOverview,
  CreateProductBatch,
  ProductBatches,
  ProductBatchDetail,
  ManufacturerCredential,
} from './manufacturer';
import { IngredientEvidence } from './manufacturer/evidence/IngredientEvidencePage';
import { CompanyProfilePage } from '../orders/CompanyProfilePage';
import { TraceabilityWorkspace } from '../product-traceability/TraceabilityWorkspace';
import { DistributorOverview, DistributorCredential } from './distributor';
import {
  RetailerOverview,
  ReceiveProductList,
  ReceiveProduct,
  QRVerification,
  ProductHistory,
  RetailerEvidenceRequests,
  RetailerCredential,
} from './retailer';
import AuditReport from './reports/AuditReportPage';
import { ScanReceiptFlow, ReceiptGatedFlow } from './receipts';
import { OrdersPage } from '../orders/OrdersPage';
import { ShipmentsWorkspace } from '../orders/ShipmentsWorkspace';
import { CustodyInventoryPage } from '../orders/CustodyInventoryPage';
import { InformationRequestsWorkspace } from '../orders/InformationRequestsWorkspace';
import { CustodyOffersWorkspace } from '../orders/CustodyOffersWorkspace';
import { useListNavigation } from '../../components/ui/ListNavigation';

export function WorkspaceScreen({ role, page: tab }: { role: WorkspaceRole; page: string }) {
  const navigate = useNavigate();
  const listNavigation = useListNavigation();
  const [params, setSearchParams] = useSearchParams();
  const subView = params.get('view') ?? '';
  const activeId = params.get('id') ?? '';
  const [discReq, setDiscReq] = useState<
    ComponentProps<typeof SelectiveDisclosure>['request'] | null
  >(null);
  const nav = (tab: string) => {
    const newView = tab === 'batches-new' || tab === 'products-new';
    const page = newView ? tab.replace('-new', '') : tab;
    navigate(`${workspacePath(role, page)}${newView ? '?view=' + tab : ''}`);
  };
  const goTo = (view: string, id = '') => setSearchParams({ view, ...(id ? { id } : {}) });
  const backToList = () => {
    if (listNavigation?.returnTo) listNavigation.goToList(listNavigation.returnTo);
    else setSearchParams({});
  };
  if (tab === 'transfers' && (role === 'supplier' || role === 'manufacturer'))
    return <CustodyOffersWorkspace role={role} />;
  if (tab === 'intake' && role === 'distributor')
    return <CustodyOffersWorkspace role={role} receiver />;
  if (tab === 'profile' && role !== 'admin') return <CompanyProfilePage role={role} />;
  if (tab === 'traceability' && role !== 'admin') return <TraceabilityWorkspace role={role} />;
  if (
    ['inventory', 'product-inventory'].includes(tab) &&
    ['supplier', 'distributor', 'manufacturer'].includes(role)
  )
    return (
      <CustodyInventoryPage
        key={tab}
        role={role as 'supplier' | 'distributor' | 'manufacturer'}
        initialKind={
          tab === 'product-inventory' || role === 'manufacturer' ? 'product' : 'ingredient'
        }
      />
    );
  if (tab === 'requests' || tab === 'sent-requests') {
    const direction = tab === 'sent-requests' ? 'sent' : undefined;
    return (
      <InformationRequestsWorkspace key={tab} role={role} initialDirection={direction}>
        {role === 'supplier' ? (
          // The open request lives in the URL too, so the category tab and browser Back return to the list.
          discReq && params.get('requestId') === discReq.requestId ? (
            <SelectiveDisclosure
              key={discReq.requestId}
              request={discReq}
              onBack={() => setSearchParams({ tab: 'evidence' })}
            />
          ) : (
            <InformationRequests
              onRespond={(request) => {
                setDiscReq(request);
                if (params.get('requestId') !== request.requestId)
                  setSearchParams({ tab: 'evidence', requestId: request.requestId });
              }}
              initialDirection="received"
              hideDirection
            />
          )
        ) : role === 'manufacturer' ? (
          <IngredientEvidence
            onNav={nav}
            hideComposer={!params.get('batchId')}
            initialBatchId={params.get('batchId') ?? undefined}
          />
        ) : role === 'retailer' ? (
          <RetailerEvidenceRequests
            embedded
            initialProductBatchId={params.get('productBatchId') ?? undefined}
            initialIngredientBatchId={params.get('batchId') ?? undefined}
          />
        ) : undefined}
      </InformationRequestsWorkspace>
    );
  }
  if (role !== 'admin' && ['shipments', 'product-shipments', 'arrivals'].includes(tab))
    return (
      <ShipmentsWorkspace
        key={`${role}-${tab}`}
        role={role}
        section={tab === 'arrivals' ? 'intake' : role === 'distributor' ? 'deliveries' : 'tracking'}
        initialKind={
          role === 'retailer' ||
          tab === 'product-shipments' ||
          (tab === 'transfers' && role === 'manufacturer')
            ? 'product'
            : 'ingredient'
        }
        initialView="shipments"
        initialShipmentId={params.get('shipmentId') ?? ''}
        initialOfferId={params.get('offerId') ?? ''}
        initialOrderId={params.get('orderId') ?? ''}
        initialBatchId={params.get('batchId') ?? ''}
      />
    );
  if (
    role !== 'admin' &&
    role !== 'distributor' &&
    ['orders', 'product-orders', 'browse', 'ingredients'].includes(tab)
  )
    return (
      <OrdersPage
        key={tab}
        role={role}
        initialOrderId={params.get('orderId') ?? ''}
        initialBatchId={params.get('batchId') ?? ''}
        mode={['browse', 'ingredients'].includes(tab) ? 'browse' : 'manage'}
        fixedDirection={role === 'supplier' || tab === 'product-orders' ? 'received' : 'sent'}
      />
    );
  if (role === 'admin') {
    if (tab === 'profile') return <OrganisationProfilePage />;
    if (tab === 'overview') return <AdminOverview onNav={nav} />;
    if (tab === 'applications') return <Applications />;
    if (['credentials', 'accesscontrol', 'stakeholders'].includes(tab))
      return <CompanyCredentials />;
    if (['roles', 'matrix'].includes(tab))
      return <AccessControlScreen key={tab} section={tab as 'roles' | 'matrix'} />;
    if (tab === 'discrepancies') return <DiscrepancyManagement />;
    if (tab === 'audit') return <AdminAuditReport />;
  }

  if (role === 'supplier') {
    if (tab === 'overview') return <SupplierOverview onNav={nav} />;
    if (tab === 'batches') {
      if (subView === 'batches-new')
        return (
          <RegisterBatch
            onBack={() => setSearchParams({})}
            onCompleted={(batchId) => {
              notify('Ingredient batch registered.', 'success');
              setSearchParams({ opened: batchId });
            }}
          />
        );
      if (subView === 'batch-detail')
        return <IngredientBatchDetail batchId={activeId} onBack={backToList} />;
      return (
        <IngredientBatches
          onNew={() => goTo('batches-new')}
          openBatchId={params.get('opened') ?? undefined}
          onOpened={() =>
            setSearchParams(
              { batchId: params.get('opened') ?? params.get('batchId') ?? '' },
              { replace: true },
            )
          }
        />
      );
    }
    if (tab === 'mycredential') return <SupplierCredential />;
    if (tab === 'audit') return <AuditReport />;
  }

  if (role === 'manufacturer') {
    if (tab === 'overview') return <ManufacturerOverview onNav={nav} />;
    if (tab === 'products') {
      if (subView === 'products-new')
        return (
          <CreateProductBatch
            resumeBatchId={
              /^0x[\da-f]{64}$/i.test(params.get('createdBatchId') ?? '')
                ? params.get('createdBatchId')!
                : undefined
            }
            onCreated={(batchId) =>
              setSearchParams(
                (current) => {
                  const next = new URLSearchParams(current);
                  next.set('createdBatchId', batchId);
                  return next;
                },
                { replace: true },
              )
            }
            onBack={() => setSearchParams({})}
            onViewProduct={(id) => goTo('product-detail', id)}
          />
        );
      if (subView === 'product-detail')
        return (
          <ProductBatchDetail
            batchId={activeId}
            onBack={backToList}
            onTransfer={() =>
              navigate(workspacePath(role, 'transfers') + '?batchId=' + encodeURIComponent(activeId))
            }
            onIngredientDetail={(batchId) =>
              navigate(
                workspacePath(role, 'ingredients') + '?batchId=' + encodeURIComponent(batchId),
              )
            }
          />
        );
      return (
        <ProductBatches
          section={subView === 'ingredients' ? 'ingredients' : 'products'}
          ingredientBatchId={params.get('batchId') ?? undefined}
          onSectionChange={(section) =>
            setSearchParams(section === 'ingredients' ? { view: 'ingredients' } : {})
          }
          onNew={() => goTo('products-new')}
          onTransfer={() => nav('transfers')}
          onDetail={(id) => goTo('product-detail', id)}
        />
      );
    }
    if (tab === 'mycredential') return <ManufacturerCredential />;
    if (tab === 'audit') return <AuditReport />;
  }

  if (role === 'distributor') {
    if (tab === 'overview') return <DistributorOverview onNav={nav} />;
    if (tab === 'mycredential') return <DistributorCredential />;
    if (tab === 'audit') return <AuditReport />;
  }

  if (role === 'retailer') {
    if (tab === 'overview') return <RetailerOverview onNav={nav} />;
    if (tab === 'receive') {
      if (subView === 'receive-detail')
        return (
          <ReceiveProduct
            shipmentId={activeId}
            onBack={backToList}
            onViewHistory={(batch) =>
              navigate(
                `${workspacePath('retailer', 'history')}?view=history-detail&id=${encodeURIComponent(batch)}`,
              )
            }
          />
        );
      if (subView === 'scan-receipt')
        return <ScanReceiptFlow role="retailer" onDone={() => setSearchParams({})} />;
      if (subView === 'qr-gate')
        return (
          <ReceiptGatedFlow
            role="retailer"
            expectedTransferId={activeId || undefined}
            onDone={() => setSearchParams({})}
          />
        );
      return (
        <ReceiveProductList
          onSelect={(id) => goTo('receive-detail', id)}
          onAccept={(_id, transferRef) => goTo('qr-gate', transferRef)}
          onScanReceipt={() => goTo('scan-receipt')}
        />
      );
    }
    if (tab === 'scan')
      return <QRVerification initialBatch={activeId || undefined} onBack={() => nav('overview')} />;
    if (tab === 'history') {
      if (subView === 'history-detail')
        return <QRVerification initialBatch={activeId} onBack={backToList} />;
      return (
        <ProductHistory
          onView={(batch) =>
            navigate(
              workspacePath(role, 'traceability') +
                '?' +
                new URLSearchParams({ kind: 'product', batchId: batch }),
            )
          }
        />
      );
    }
    if (tab === 'mycredential') return <RetailerCredential />;
    if (tab === 'audit') return <AuditReport />;
  }

  return null;
}
