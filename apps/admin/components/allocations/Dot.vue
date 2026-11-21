<script setup lang="ts">
defineProps<{ source: "stock" | "receiving" | "transfer" }>();
</script>

<template>
  <span
    class="alloc-dot"
    :class="source === 'stock' ? 'dot-stock' : source === 'transfer' ? 'dot-transfer' : 'dot-receiving'"
    aria-hidden="true"
  />
</template>

<style scoped>
.alloc-dot {
  flex-shrink: 0;
  width: 0.5rem;
  height: 0.5rem;
  border-radius: 50%;
}
.dot-stock {
  background: #1e7a46;
}
.dot-receiving {
  background: #1a6fc4;
}
.dot-transfer {
  background: #9333ea;
}
</style>
