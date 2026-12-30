<script setup>
// A long booking flow the way real ones behave: slow endpoints, a debounced lookup, animated steps, a delayed summary.
import { onMounted, ref, watch } from 'vue'

const DAYS = 12
const step = ref(0)
const places = ref(null)
const picked = ref([])
const day = ref(null)
const slots = ref(null)
const slot = ref(null)
const owner = ref('')
const matches = ref([])
const chosenOwner = ref(null)
const total = ref(null)

const get = async (url) => (await fetch(url)).json()
onMounted(async () => {
  places.value = await get('/api/slow/places')
})
const toggle = (p) => {
  picked.value = picked.value.includes(p) ? picked.value.filter((x) => x !== p) : [...picked.value, p]
}
watch(day, async (d) => {
  slots.value = null
  slots.value = await get(`/api/slow/slots?day=${d}`)
})
let timer
watch(owner, (q) => {
  clearTimeout(timer)
  timer = setTimeout(async () => {
    matches.value = await get(`/api/slow/people?q=${encodeURIComponent(q)}`)
  }, 400)
})
const next = () => {
  step.value++
  if (step.value === 3) setTimeout(async () => (total.value = (await get('/api/slow/total')).total), 700)
}
</script>

<template>
  <main data-test="wizard">
    <h1>Book a place</h1>
    <Transition name="slide" mode="out-in">
      <section v-if="step === 0" key="0">
        <p v-if="!places" class="spinner">Loading places</p>
        <button v-for="p in places" v-else :key="p" class="place" :class="{ on: picked.includes(p) }" @click="toggle(p)">{{ p }}</button>
        <button data-test="to-times" :disabled="picked.length === 0" @click="next">Next: Pick times</button>
      </section>
      <section v-else-if="step === 1" key="1">
        <button v-for="d in DAYS" :key="d" class="day" :class="{ on: day === d }" @click="day = d">{{ d }}</button>
        <p v-if="day && !slots" class="spinner">Loading times</p>
        <button v-for="s in slots" v-else :key="s" class="slot" :class="{ on: slot === s }" @click="slot = s">{{ s }}</button>
        <button data-test="to-owner" :disabled="!slot" @click="next">Next: Owner</button>
      </section>
      <section v-else-if="step === 2" key="2">
        <input v-model="owner" data-test="owner" placeholder="Search people" />
        <button v-for="m in matches" :key="m" class="person" :class="{ on: chosenOwner === m }" @click="chosenOwner = m">{{ m }}</button>
        <button data-test="to-summary" :disabled="!chosenOwner" @click="next">Next: Summary</button>
      </section>
      <section v-else key="3" data-test="summary">
        <h2>Summary</h2>
        <p>{{ picked.join(', ') }} on day {{ day }} at {{ slot }} for {{ chosenOwner }}</p>
        <p v-if="total === null" class="spinner">Working out the total</p>
        <p v-else data-test="total">Total {{ total }}</p>
      </section>
    </Transition>
  </main>
</template>

<style scoped>
.on { background: #1d4ed8; color: #fff; }
.slide-enter-active, .slide-leave-active { transition: all 0.3s ease; }
.slide-enter-from, .slide-leave-to { opacity: 0; transform: translateX(24px); }
</style>
