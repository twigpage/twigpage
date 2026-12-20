import { lazy } from 'react'
import { createBrowserRouter } from 'react-router'
import { SignInPage } from '../auth/SignInPage.tsx'
import { HomeRedirect } from '../page/HomeRedirect.tsx'
import { PageRoute, SlugRoute } from '../page/PageRoute.tsx'
import { SpaceRoute } from '../page/SpaceRoute.tsx'
import { Layout } from '../shell/Layout.tsx'
import { AuthGate } from './AuthGate.tsx'
import { CrashScreen } from './CrashScreen.tsx'
import { NotFoundPage } from './StatusPages.tsx'

const SettingsPage = lazy(() => import('../settings/SettingsPage.tsx'))
const AdminPage = lazy(() => import('../admin/AdminPage.tsx'))

export function createRouter() {
  return createBrowserRouter([
    { path: '/sign-in', element: <SignInPage />, errorElement: <CrashScreen /> },
    {
      element: <AuthGate />,
      errorElement: <CrashScreen />,
      children: [
        {
          element: <Layout />,
          errorElement: <CrashScreen />,
          children: [
            { index: true, element: <HomeRedirect /> },
            { path: 'p/:segment', element: <PageRoute /> },
            { path: 's/:spaceId', element: <SpaceRoute /> },
            { path: 'settings/*', element: <SettingsPage /> },
            { path: 'admin/*', element: <AdminPage /> },
            { path: ':segment', element: <SlugRoute /> },
            { path: '*', element: <NotFoundPage /> },
          ],
        },
      ],
    },
  ])
}
