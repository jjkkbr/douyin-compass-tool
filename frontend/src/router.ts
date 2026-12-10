import { createRouter, createWebHistory } from 'vue-router';
import LoginView from './views/LoginView.vue';
import MainLayout from './views/MainLayout.vue';
import CompassSearchView from './views/CompassSearchView.vue';
import ProductDatabaseView from './views/ProductDatabaseView.vue';
import SimilarReviewView from './views/SimilarReviewView.vue';
import ScheduleTasksView from './views/ScheduleTasksView.vue';
import SettingsView from './views/SettingsView.vue';

export const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes: [
    {
      path: '/login',
      name: 'login',
      component: LoginView,
    },
    {
      path: '/',
      component: MainLayout,
      redirect: '/compass',
      children: [
        { path: 'compass', name: 'compass', component: CompassSearchView },
        { path: 'products', name: 'products', component: ProductDatabaseView },
        { path: 'reviews', name: 'reviews', component: SimilarReviewView },
        { path: 'tasks', name: 'tasks', component: ScheduleTasksView },
        { path: 'settings', name: 'settings', component: SettingsView },
      ],
    },
  ],
});

router.beforeEach((to, _from, next) => {
  const token = localStorage.getItem('compass_token');
  if (to.path !== '/login' && !token) {
    next('/login');
  } else {
    next();
  }
});
