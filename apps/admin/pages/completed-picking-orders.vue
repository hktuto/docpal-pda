<!-- /completed-picking-orders: the picking-order list in "completed only"
     mode. Own route record rendering the shared list component (an `alias`
     would merge both paths into one route record and vue-router then rejects
     navigating between them as a redundant navigation). -->
<script setup lang="ts">
import PickingOrdersList from "~/pages/picking-orders/index.vue";
</script>

<template>
  <PickingOrdersList />
</template>
