export function useStatusLabel() {
  const { t } = useI18n();

  return {
    receiving: (code: string) => t(`status.receiving.${code}`),
    putAway: (code: string) => t(`status.putAway.${code}`),
    picking: (code: string) => t(`status.picking.${code}`),
    allocation: (code: string) => t(`status.allocation.${code}`),
    goodsVerify: (code: string) => t(`status.goodsVerify.${code}`),
  };
}
