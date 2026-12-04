<!-- /completed-receiving-cn: the CN receiving list in "completed only" mode.
     Own route record rendering the shared list component (an `alias` would
     merge both paths into one route record and vue-router then rejects
     navigating between them as a redundant navigation). -->
<script setup lang="ts">
import ReceivingCnList from "~/pages/receiving-cn/index.vue";
</script>

<template>
  <ReceivingCnList />
</template>
